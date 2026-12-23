/**
 * One lookup order for a bare name at a use site, shared by go-to-definition, references (which
 * verify through go-to-definition), and the detailed call graph.
 *
 * `resolveBareName` is synchronous: it reads parsed files through a parsed-file provider
 * and never awaits. The few steps that need async member lookup return a `deferred` resolution
 * with the answer to use when that lookup finds nothing; {@link settleNameResolution} runs those
 * steps. Navigation settles immediately; the graph settles after its body walk.
 */

import { withCsharpGlobalUsings } from "./csharp-global-usings.js";
import type { SyntaxNodeLike } from "../languages/types.js";
import type { FileId } from "../types.js";

import { sliceText } from "../util/ast.js";
import {
  collectMemberAccessChain,
  isReceiverNameNode,
  isQualifiedTypeSuffix,
  kotlinQualifiedExpression,
} from "../util/member-access.js";
import { isJvmLanguage, type JvmLanguageId } from "../util/syntax-tree.js";
import { MEMBER_ACCESS_ROWS } from "../util/member-access-tables.js";
import { resolveGoLiteralField } from "./member-lookup-policies/go-owner.js";
import { memberLookupPolicyFor } from "./member-lookup-policies/index.js";
import { swiftShorthandContextType } from "./swift-enum.js";
import { fileIdentityKey } from "../util/paths.js";
import {
  isAmbiguousResolutionReason,
  AMBIGUOUS_CSHARP_ALIAS_MEMBER_REASON,
  AMBIGUOUS_CSHARP_ATTRIBUTE_REASON,
  AMBIGUOUS_IMPLICIT_MEMBER_REASON,
  NON_LEXICAL_SELECTOR_REASON,
  UNPROVEN_CSHARP_ALIAS_MEMBER_REASON,
  UNPROVEN_CSHARP_HEADER_PARAMETER_REASON,
  UNPROVEN_KOTLIN_LAMBDA_RECEIVER_REASON,
  UNRESOLVED_QUALIFIED_TYPE_REASON,
} from "./ambiguous-resolution.js";
import {
  kotlinLambdaReceiverVerdict,
  kotlinReceiverCallFallback,
  type LambdaReceiverCache,
  type LambdaReceiverEnvironment,
} from "./kotlin-lambda-receiver.js";
import { declaresMembers } from "../graphs/symbol-graph-detailed/receiver-calls.js";

import {
  csharpAliasAt,
  csharpAliasMemberLookup,
  csharpHeaderParameterOverride,
  findReceiverTypeMember,
  memberAcceptsCallAt,
  resolveCppImplicitMember,
  resolveCppMemberInitializer,
  resolveImplicitSelfMember,
  resolveJvmQualifiedPath,
  resolveMemberAccessDefinition,
  resolveSwiftNestedTypePath,
  memberLookupDeps,
} from "./navigation-goto.js";
import { definitionForBinding, getOrBuildScopeIndex, laterLocalShadowsUse } from "./navigation-local.js";
import { genericNamedImportStage } from "./navigation-named-core.js";
import { findClosestScopeBinding } from "./scope-lookup.js";

import { okGoToResult } from "./navigation-provenance.js";

import { createLoadingParsedFileProvider, ensureParsedContextForIndex, withParsedFiles } from "./parsed-cache.js";

import { nameLookupPolicyFor } from "./name-lookup-policies/index.js";
import { rejectsLexicalBindingAtSelector, scopeNodesFor } from "./scope-nodes.js";
import { resolveCsharpNamedArgument } from "./name-lookup-policies/csharp-named-arguments.js";
import { settleJavaSwitchCase } from "./name-lookup-policies/java-switch-cases.js";
import { definitionWithoutDeferredSteps } from "./name-resolution-types.js";
import type {
  BareNameUse,
  DeferredNameRequest,
  JvmTypeNameResolver,
  NameLookupState,
  NameResolution,
  PositionedNameResolver,
} from "./name-resolution-types.js";

export type {
  BareNameUse,
  DeferredNameRequest,
  NameLookupPolicy,
  NameLookupState,
  NameResolution,
} from "./name-resolution-types.js";

import { type GoToResult, type ImportBinding, type ModuleIndex, type ProjectIndex, type SymbolDef } from "./types.js";
import { fileBindingIsUnshadowed } from "./scope.js";
import { rangeContains } from "./reference-context.js";

/** The PHP `use` binding whose source or alias token covers a 0-based position. */
export function phpImportAtPosition(
  imports: readonly ImportBinding[],
  line: number,
  column: number,
): Extract<ImportBinding, { kind: "named" }> | undefined {
  const position = { row: line + 1, column: column + 1 };
  for (const imp of imports) {
    if (imp.kind !== "named" || imp.mechanism !== "php") continue;
    if (
      (imp.importedRange && rangeContains(imp.importedRange, position)) ||
      (imp.localRange && rangeContains(imp.localRange, position))
    ) {
      return imp;
    }
  }
  return undefined;
}

/** Resolve JVM type syntax using the same on-demand parsed files as positioned navigation. */
export const resolveJvmTypeName: JvmTypeNameResolver = (index, mod, parsed, scopeIndex, node) => {
  const files = createLoadingParsedFileProvider(index, { file: mod.file, parsed });
  const use: BareNameUse = {
    index,
    mod,
    file: mod.file,
    parsed,
    scopeIndex,
    files,
    node,
    name: sliceText(node, parsed.source),
  };
  return withParsedFiles(files, () => resolveBareName(use));
};

export const resolvePositionedName: PositionedNameResolver = async (
  index,
  mod,
  parsed,
  scopeIndex,
  node,
  typeOnly,
  resolveCallee,
) => {
  const files = createLoadingParsedFileProvider(index, { file: mod.file, parsed });
  const use = { index, mod, file: mod.file, parsed, scopeIndex, files, node, name: sliceText(node, parsed.source) };
  const result = await withParsedFiles(files, () => resolveBareName(use, typeOnly));
  // A JVM constructor's type token may also look like a bare call. An implicit method
  // of the enclosing class cannot supply a type, including a method's type parameter.
  if (typeOnly && isJvmLanguage(parsed.sup.id)) {
    return definitionWithoutDeferredSteps(result);
  }
  const settled = await settleNameResolution(use, result, resolveCallee ? { resolveCallee } : undefined);
  return settled?.status === "ok" ? settled.definition : null;
};

/** File import aliases yield to closer lexical bindings unless a language policy says otherwise. */
export function moduleAliasIsUnshadowed(use: BareNameUse, aliasFrom?: string): boolean {
  const policy = nameLookupPolicyFor(use.parsed.sup.id);
  if (policy.shadowsModuleAlias?.(use)) return false;
  const closestBinding = findClosestScopeBinding(use.scopeIndex, use.name, use.node, use.parsed.sup);
  if (policy.moduleAliasIsUnshadowed) {
    return policy.moduleAliasIsUnshadowed({ use, lookupName: use.name, closestBinding });
  }
  return fileBindingIsUnshadowed(use.scopeIndex, closestBinding, aliasFrom);
}

/** Resolves a qualified JVM name through a visible type owner or a declared package, never a bare suffix. */
function resolveQualifiedJvmName(
  use: BareNameUse,
  root: SyntaxNodeLike,
  parts: readonly string[],
  typeOnly: boolean,
  languageId: JvmLanguageId,
): SymbolDef | null {
  const { index, file, parsed, scopeIndex } = use;
  const rootName = parts[0]!;
  let rootResult = resolveBareName({ ...use, node: root, name: rootName }, typeOnly);
  while (rootResult?.status === "deferred") rootResult = rootResult.fallback;
  const definition = rootResult?.status === "ok" ? rootResult.definition : null;
  const rootDefinition = typeOnly && definition && !declaresMembers(definition) ? null : definition;
  const rootBinding = findClosestScopeBinding(scopeIndex, rootName, root, parsed.sup, typeOnly);
  if (rootDefinition || rootBinding) {
    if (!rootDefinition || !declaresMembers(rootDefinition)) return null;
    return resolveJvmQualifiedPath(index, file, languageId, rootDefinition, parts, typeOnly);
  }
  if (rootResult?.status === "not_found" && isAmbiguousResolutionReason(rootResult.reason)) return null;
  return resolveJvmQualifiedPath(index, file, languageId, null, parts, typeOnly);
}

/**
 * Resolves a bare (unqualified or C++-qualified) name at a use site. Returns `null` when no
 * lookup step answers; go-to-definition then tries a declaration at the position.
 *
 * Shared order: language pre-lexical steps, closest scope binding, its definition (with
 * overloads chosen by arity), a local declared later in the same scope, then cross-module
 * lookup (imports, compilation-unit peers, star imports) through the language's named/import stage.
 */
export function resolveBareName(
  use: BareNameUse,
  jvmTypeOnly = false,
  skipKotlinQualifiedExpression = false,
): NameResolution | null {
  const effectiveModule = withCsharpGlobalUsings(use.index, use.mod);
  if (effectiveModule !== use.mod) use = { ...use, mod: effectiveModule };
  const { index, mod, file, parsed, scopeIndex, node } = use;
  const { sup, source, tree } = parsed;
  if (isJvmLanguage(sup.id)) {
    const access = MEMBER_ACCESS_ROWS[sup.id];
    const qualifiedSuffix = isQualifiedTypeSuffix(access?.qualifiedAccess, node);
    const qualifiedContainer = node.type === "user_type" || node.type === "scoped_type_identifier";
    const segments =
      qualifiedSuffix || qualifiedContainer ? (access?.qualifiedAccess?.typeSegments?.(node) ?? null) : null;
    if (segments) {
      const parts = segments.map((segment) => sliceText(segment, source));
      const target = resolveQualifiedJvmName(use, segments[0]!, parts, true, sup.id);
      return target
        ? okGoToResult(index, target, { resolution: "member-access", confidence: "medium" })
        : { status: "not_found", reason: UNRESOLVED_QUALIFIED_TYPE_REASON };
    }
    if (qualifiedSuffix) {
      return { status: "not_found", reason: UNRESOLVED_QUALIFIED_TYPE_REASON };
    }
    const expression = skipKotlinQualifiedExpression ? null : kotlinQualifiedExpression(sup, access, node);
    if (expression) {
      const chain = collectMemberAccessChain({ sup, source, chainNode: expression });
      if (!chain || !isReceiverNameNode(sup, chain.base.type)) {
        return { status: "not_found", reason: UNRESOLVED_QUALIFIED_TYPE_REASON };
      }
      const parts = [sliceText(chain.base, source), ...chain.names.toReversed()];
      const target = resolveQualifiedJvmName(use, chain.base, parts, false, sup.id);
      return target
        ? okGoToResult(index, target, { resolution: "member-access", confidence: "medium" })
        : { status: "not_found", reason: UNRESOLVED_QUALIFIED_TYPE_REASON };
    }
  }
  const policy = nameLookupPolicyFor(sup.id);
  const lookupName = policy.lookupName?.(use) ?? use.name;
  const early = policy.beforeLexical?.(use, lookupName, resolveBareName);
  if (early !== undefined) return early;
  let found = findClosestScopeBinding(scopeIndex, lookupName, node, sup, jvmTypeOnly);
  const row = scopeNodesFor(sup.id);
  if (rejectsLexicalBindingAtSelector(row, found, node)) {
    return { status: "not_found", reason: NON_LEXICAL_SELECTOR_REASON };
  }
  // A binding the language never reads at this use gives way to the earlier one declared in the same scope.
  while (found && policy.ignoresBinding?.(use, found)) found = found.earlierSameScope ?? null;
  const state: NameLookupState = {
    use,
    lookupName,
    closestBinding: found,
  };
  const fromBinding = policy.fromClosestBinding?.(state);
  if (fromBinding !== undefined) return fromBinding;
  const rest = (): NameResolution | null => {
    const beforeLocal = policy.beforeLocal?.(state);
    if (beforeLocal !== undefined) return beforeLocal;
    const { closestBinding } = state;
    const local = closestBinding ? definitionForBinding(closestBinding, file, node, sup, source, tree, row) : null;
    if (local) {
      const adjusted = policy.onLocal?.(state, local);
      if (adjusted !== undefined) return adjusted;
      return okGoToResult(index, local, { resolution: "exact", confidence: "high" });
    }
    const unbound = policy.onUnboundLocal?.(state);
    if (unbound !== undefined) return unbound;
    if (!jvmTypeOnly && laterLocalShadowsUse(scopeIndex, lookupName, node, sup, row)) {
      return { status: "not_found", reason: "Local is not in scope before its declaration" };
    }
    const beforeCrossModule = policy.beforeCrossModule?.(state);
    if (beforeCrossModule !== undefined) return beforeCrossModule;
    if (!sup.supportsCrossModuleSymbols) return null;
    const namedImports = policy.namedImports ?? genericNamedImportStage;
    const resolved = namedImports(
      index,
      mod,
      file,
      sup,
      policy.crossModuleName?.(state) ?? lookupName,
      policy.cNamespace?.(node),
      node.startIndex,
      { node, source, ...(jvmTypeOnly ? { typeOnly: true } : {}) },
      scopeIndex,
    );
    const adjusted = policy.afterCrossModule?.(state, resolved);
    return adjusted !== undefined ? adjusted : resolved;
  };
  return policy.wrapRest ? policy.wrapRest(state, rest) : rest();
}

/** How a consumer settles deferred steps. */
export type SettleNameOptions = {
  /** The graph records no edge when the member a call names cannot accept its argument count. */
  requireAcceptedArity?: boolean;
  /** Resolves included C/C++ star candidates; navigation owns this recovery. */
  recoverIncludedStar?: (lookupName: string, cNamespace: "tag" | "ordinary" | undefined) => Promise<GoToResult | null>;
  /**
   * Resolves the callee of a call that receives a lambda, as go-to-definition resolves it. Kotlin proves a lambda's
   * receiver from that callee's declaration; without it every such callee is unresolved.
   */
  resolveCallee?: (callee: SyntaxNodeLike) => Promise<SymbolDef | null>;
  /** Receivers already proven for the lambdas of this use's file, shared by every use the consumer settles there. */
  lambdaReceivers?: LambdaReceiverCache;
};

/**
 * A C# name that a using alias also names: a member of an enclosing type binds it first (only a nested type in a type
 * position). Project bases and partial parts must be readable; members of external bases are not indexed.
 */
async function settleCsharpAliasMember(use: BareNameUse, lookupName: string): Promise<GoToResult | undefined> {
  const { index, mod, node } = use;
  const lookup = await csharpAliasMemberLookup(index, mod, node, lookupName);
  if (lookup.status === "none") return undefined;
  if (lookup.status === "unproven") {
    if (!csharpAliasAt(index, mod, lookupName, node)) return undefined;
    return { status: "not_found", reason: UNPROVEN_CSHARP_ALIAS_MEMBER_REASON };
  }
  if (!lookup.member) return { status: "not_found", reason: AMBIGUOUS_CSHARP_ALIAS_MEMBER_REASON };
  return okGoToResult(index, lookup.member, { resolution: "member-access", confidence: "medium" });
}

/**
 * A C# attribute name `Marker` names the type `Marker` or `MarkerAttribute`. One of them settles the use; both are the
 * ambiguity C# rejects (spelled `@Marker` or `MarkerAttribute`, it is not ambiguous and never reaches this).
 */
async function settleCsharpAttributeSuffix(
  use: BareNameUse,
  plainResolution: NameResolution | null,
  options: SettleNameOptions,
): Promise<GoToResult | null> {
  const plain = await settleNameResolution({ ...use, attributeSuffixTried: true }, plainResolution, options);
  const suffixedUse: BareNameUse = { ...use, name: `${use.name}Attribute`, attributeSuffixTried: true };
  const suffixed = await settleNameResolution(suffixedUse, resolveBareName(suffixedUse), options);
  if (suffixed?.status !== "ok") return plain;
  if (plain?.status !== "ok") return suffixed;
  const same =
    fileIdentityKey(plain.definition.file) === fileIdentityKey(suffixed.definition.file) &&
    plain.definition.range.start.index === suffixed.definition.range.start.index;
  if (same) return plain;
  // A type that is no attribute class is not a candidate: exactly one provable attribute class settles the use.
  const plainIsAttribute = await namesAttributeBase(use.index, plain.definition);
  const suffixedIsAttribute = await namesAttributeBase(use.index, suffixed.definition);
  if (plainIsAttribute !== suffixedIsAttribute) return plainIsAttribute ? plain : suffixed;
  return { status: "not_found", reason: AMBIGUOUS_CSHARP_ATTRIBUTE_REASON };
}

/** Whether a class lists a base type spelled `...Attribute` (`Attribute`, `System.Attribute`, `ValidationAttribute`). */
async function namesAttributeBase(index: ProjectIndex, def: SymbolDef): Promise<boolean> {
  const start = def.range.start.index;
  if (start === undefined) return false;
  const parsed = await ensureParsedContextForIndex(index, def.file).catch(() => null);
  const declaration = parsed?.tree.rootNode.descendantForIndex(start, start).parent;
  const baseList = declaration?.namedChildren.find((child) => child.type === "base_list");
  return !!baseList?.namedChildren.some((base) => {
    const typeName = base.text.split("<")[0]!.split(".").at(-1)!.trim();
    return typeName.endsWith("Attribute");
  });
}

/** Check a contextual owner's or member's declaration syntax before accepting the result. */
async function hasDeclarationType(index: ProjectIndex, definition: SymbolDef, type: string): Promise<boolean> {
  const start = definition.range.start.index;
  if (start === undefined) return false;
  const parsed = await ensureParsedContextForIndex(index, definition.file).catch(() => null);
  return parsed?.tree.rootNode.descendantForIndex(start, start).parent?.type === type;
}

/**
 * A C# header parameter read in a member body: a member of another part or a project base class that shares its name
 * binds first. Nothing found leaves the parameter as the answer.
 */
async function settleCsharpHeaderParameterMember(
  use: BareNameUse,
  request: Extract<DeferredNameRequest, { kind: "csharp-header-parameter-member" }>,
): Promise<GoToResult | undefined> {
  const { index, mod } = use;
  const lookup = await csharpHeaderParameterOverride(index, mod, request.owner, request.lookupName);
  if (lookup.status === "none") return undefined;
  if (lookup.status === "unproven") return { status: "not_found", reason: UNPROVEN_CSHARP_HEADER_PARAMETER_REASON };
  if (!lookup.member) return { status: "not_found", reason: AMBIGUOUS_IMPLICIT_MEMBER_REASON };
  return okGoToResult(index, lookup.member, { resolution: "member-access", confidence: "medium" });
}

/** The enum case a leading-dot name selects in the type its context proves, if any. */
async function settleSwiftEnumCase(use: BareNameUse, options: SettleNameOptions): Promise<SymbolDef | undefined> {
  const contextual = await swiftShorthandContextType(use, options.resolveCallee);
  if (!contextual) return undefined;
  const { index, name } = use;
  // `.none` and `.some` in a `Type?` context are `Optional`'s own cases, not `Type`'s.
  if (contextual.optional && (name === "none" || name === "some")) return undefined;
  const { module, parsed: typeParsed, node: typeNode } = contextual;
  const policy = memberLookupPolicyFor(use.parsed.sup.id);
  const leading = { node: use.node, name, optionSet: contextual.optionSet };
  if (contextual.enclosing) {
    return await policy.contextualMember?.(index, { mod: module, node: typeNode }, leading, memberLookupDeps);
  }
  const scopeIndex = getOrBuildScopeIndex(
    index,
    module.file,
    typeParsed.source,
    typeParsed.sup,
    module,
    typeParsed.tree,
  );
  const files = createLoadingParsedFileProvider(index, { file: module.file, parsed: typeParsed });
  const typeUse: BareNameUse = {
    index,
    mod: module,
    file: module.file,
    parsed: typeParsed,
    scopeIndex,
    files,
    node: typeNode,
    name: sliceText(typeNode, typeParsed.source),
  };
  const typeResolution = await withParsedFiles(files, () => resolveBareName(typeUse));
  const type = await settleNameResolution(typeUse, typeResolution, options);
  return type?.status === "ok"
    ? await policy.contextualMember?.(index, { owner: type.definition }, leading, memberLookupDeps)
    : undefined;
}

/**
 * What the lambdas around a Kotlin bare call decide: a member of the closest receiver that declares the name, or
 * `undefined` when no receiver claims it and the lookup goes on. A receiver whose members are not indexed may declare
 * the name, which hides a member of the enclosing type. A file-level function can still answer unless an in-scope
 * extension applies to the receiver: an ambiguous extension set never falls back to a same-named global function.
 * A known external receiver that declares the name, or a project receiver's possibly invokable property, also hides
 * every project fallback.
 */
async function settleKotlinLambdaReceiver(
  use: BareNameUse,
  request: Extract<DeferredNameRequest, { kind: "kotlin-lambda-receiver-member" }>,
  fallback: NameResolution | null,
  options: SettleNameOptions,
): Promise<GoToResult | null | undefined> {
  const { index, mod, node, parsed } = use;
  const env: LambdaReceiverEnvironment = {
    index,
    site: { mod, parsed, scopeIndex: use.scopeIndex },
    resolveCallee: options.resolveCallee ?? (() => Promise.resolve(null)),
    resolveTypeName: resolveJvmTypeName,
    classified: options.lambdaReceivers ?? new Map(),
  };
  const verdict = await kotlinLambdaReceiverVerdict(env, {
    node,
    name: request.lookupName,
    receivers: request.receivers,
    value: request.value,
  });
  if (verdict.status === "member") {
    return okGoToResult(index, verdict.member, { resolution: "member-access", confidence: "medium" });
  }
  if (verdict.status === "shadowed") return { status: "not_found", reason: UNPROVEN_KOTLIN_LAMBDA_RECEIVER_REASON };
  const candidate = await settleNameResolution(use, fallback, options);
  if (candidate?.status !== "ok") return candidate;
  const unproven = { status: "not_found", reason: UNPROVEN_KOTLIN_LAMBDA_RECEIVER_REASON } as const;
  if (request.value) return verdict.status === "unproven" ? unproven : candidate;
  if (verdict.status === "unproven" && candidate.definition.isMember) return unproven;
  const target = await kotlinReceiverCallFallback(env, node, candidate.definition, request.receivers);
  if (!target) return unproven;
  return target === candidate.definition
    ? candidate
    : okGoToResult(index, target, { resolution: "exact", confidence: "high" });
}

/** Runs the async member steps a {@link resolveBareName} result deferred. */
export async function settleNameResolution(
  use: BareNameUse,
  resolution: NameResolution | null,
  options: SettleNameOptions = {},
): Promise<GoToResult | null> {
  let current = resolution;
  while (current?.status === "deferred") {
    const { request, fallback, hidden } = current;
    const { index, mod, node, name, parsed } = use;
    if (request.kind === "cpp-implicit-member") {
      const member = await resolveCppImplicitMember(
        index,
        mod,
        node,
        name,
        parsed,
        use.scopeIndex,
        options.requireAcceptedArity,
      );
      if (member) return okGoToResult(index, member, { resolution: "member-access", confidence: "high" });
      if (member === null) return hidden ?? null;
    } else if (request.kind === "cpp-member-initializer") {
      const member = await resolveCppMemberInitializer(index, mod, node, name, parsed);
      if (member) return okGoToResult(index, member, { resolution: "member-access", confidence: "high" });
    } else if (request.kind === "implicit-self-member") {
      const member = await resolveImplicitSelfMember(index, mod, node, request.lookupName, parsed);
      // The graph records no edge for a call its target cannot accept, and does not fall back.
      if (
        member &&
        options.requireAcceptedArity &&
        !memberAcceptsCallAt(index, member, node, parsed.source, parsed.sup.id)
      ) {
        return null;
      }
      if (member) return okGoToResult(index, member, { resolution: "member-access", confidence: "medium" });
      // A member hides the name but none is a unique, reachable target (static context, ambiguity).
      if (member === null) return { status: "not_found", reason: AMBIGUOUS_IMPLICIT_MEMBER_REASON };
    } else if (request.kind === "csharp-alias-member") {
      const settled = await settleCsharpAliasMember(use, request.lookupName);
      if (settled) return settled;
    } else if (request.kind === "csharp-attribute-suffix") {
      return await settleCsharpAttributeSuffix(use, fallback, options);
    } else if (request.kind === "csharp-header-parameter-member") {
      const settled = await settleCsharpHeaderParameterMember(use, request);
      if (settled) return settled;
    } else if (request.kind === "csharp-named-argument") {
      const parameter = await resolveCsharpNamedArgument(
        use,
        request.call,
        (callee) => settleNameResolution(callee, resolveBareName(callee), options),
        resolveJvmTypeName,
        resolvePositionedName,
      );
      if (parameter) return okGoToResult(index, parameter, { resolution: "exact", confidence: "high" });
    } else if (request.kind === "java-switch-case") {
      return settleJavaSwitchCase(
        use,
        request.subject,
        request.declaredType,
        resolveJvmTypeName,
        resolvePositionedName,
        (subjectUse, typeOnly) => settleNameResolution(subjectUse, resolveBareName(subjectUse, typeOnly), options),
        () => settleNameResolution(use, fallback, options),
      );
    } else if (request.kind === "contextual-member") {
      const ownerUse = { ...use, node: request.owner, name: sliceText(request.owner, parsed.source) };
      const ownerResolution = resolveBareName(ownerUse, request.jvmTypeOnly);
      const owner = await settleNameResolution(ownerUse, ownerResolution, options);
      const ownerMatches =
        owner?.status === "ok" &&
        declaresMembers(owner.definition) &&
        (!request.ownerDeclarationType ||
          (await hasDeclarationType(index, owner.definition, request.ownerDeclarationType)));
      if (ownerMatches && owner?.status === "ok") {
        const result = await findReceiverTypeMember(index, mod, node, owner.definition, name, undefined);
        const memberMatches =
          result.status === "member" &&
          result.member.kind === request.expectedKind &&
          (!request.memberDeclarationType ||
            (await hasDeclarationType(index, result.member, request.memberDeclarationType)));
        if (memberMatches && result.status === "member") {
          return okGoToResult(index, result.member, { resolution: "member-access", confidence: "high" });
        }
      }
    } else if (request.kind === "go-literal-key") {
      const settled = await resolveGoLiteralField(
        use,
        request.type,
        ({ mod, file, parsed }, scopeIndex, owner, qualified) => {
          if (qualified) {
            return resolveMemberAccessDefinition({
              index,
              mod,
              node: owner,
              ...parsed,
              scopeIndex,
              resolveJvmTypeName,
              resolvePositionedName,
            });
          }
          const ownerUse = {
            ...use,
            mod,
            file,
            parsed,
            scopeIndex,
            node: owner,
            name: sliceText(owner, parsed.source),
          };
          return settleNameResolution(ownerUse, resolveBareName(ownerUse), options);
        },
        memberLookupDeps,
      );
      if (settled) return settled;
      current = request.valueFallback();
      continue;
    } else if (request.kind === "swift-enum-case") {
      const member = await settleSwiftEnumCase(use, options);
      if (member) return okGoToResult(index, member, { resolution: "member-access", confidence: "medium" });
      // Without a proven context, the bare-name answer stays only when it is a static member that fits the use: a
      // call names a function or a function-valued variable, never a variable that holds a value.
      const named = await settleNameResolution(use, request.staticFallback, options);
      const fallbackPolicy = memberLookupPolicyFor(parsed.sup.id);
      const fitsUse =
        named?.status === "ok" &&
        (await fallbackPolicy.staticFallbackFits?.(index, named.definition, node, memberLookupDeps));
      if (named?.status === "ok" && fitsUse) return named;
    } else if (request.kind === "swift-nested-type") {
      const owner = await resolvePositionedName(index, mod, parsed, use.scopeIndex, request.root, true);
      // An imported module is a definition too, but only a type can hold a nested type.
      const isType = owner && declaresMembers(owner);
      const nested = isType && (await resolveSwiftNestedTypePath(index, owner, request.names, mod.file));
      if (nested) return okGoToResult(index, nested, { resolution: "member-access", confidence: "medium" });
    } else if (request.kind === "kotlin-lambda-receiver-member") {
      const settled = await settleKotlinLambdaReceiver(use, request, fallback, options);
      if (settled !== undefined) return settled;
    } else {
      const recovered = await options.recoverIncludedStar?.(request.lookupName, request.cNamespace);
      if (recovered) return recovered;
    }
    current = fallback;
  }
  return current;
}

/**
 * Files a synchronous consumer must load before resolving names in `mod`: the file itself, its
 * resolved imports (TS/TSX overload checks read import targets), and for C++ the transitive
 * include closure. A lookup that reads any other file finds it missing and skips that check.
 */
export function nameResolutionPreloadFiles(index: ProjectIndex, mod: ModuleIndex, languageId: string): FileId[] {
  const files = new Map<string, FileId>([[fileIdentityKey(mod.file), mod.file]]);
  for (const file of nameLookupPolicyFor(languageId).preloadFiles?.(index, mod) ?? []) {
    files.set(fileIdentityKey(file), file);
  }
  return [...files.values()];
}
