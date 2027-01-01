import type { SyntaxNodeLike } from "../languages/types.js";
import type { FileId } from "../types.js";

import { sliceText } from "../util/ast.js";
import { memberLookupPolicyFor } from "./member-lookup-policies/index.js";
import { swiftShorthandContextType } from "./swift-enum.js";
import { fileIdentityKey } from "../util/paths.js";
import { AMBIGUOUS_IMPLICIT_MEMBER_REASON } from "./ambiguous-resolution.js";
import { type LambdaReceiverCache } from "./kotlin-lambda-receiver.js";
import { declaresMembers } from "../graphs/symbol-graph-detailed/receiver-calls.js";

import {
  memberAcceptsCallAt,
  resolveCppImplicitMember,
  resolveCppMemberInitializer,
  resolveImplicitSelfMember,
  resolveSwiftNestedTypePath,
  memberLookupDeps,
} from "./navigation-goto.js";
import { getOrBuildScopeIndex } from "./navigation-local.js";
import { findClosestScopeBinding } from "./scope-lookup.js";

import { okGoToResult } from "./navigation-provenance.js";

import { createLoadingParsedFileProvider, withParsedFiles } from "./parsed-cache.js";

import { nameLookupPolicyFor } from "./name-lookup-policies/index.js";
import { resolveScopedName } from "./scoped-name-resolution.js";
import type {
  BareNameUse,
  DeferredNameRequest,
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
  const settled = await settleNameResolution(use, result, resolveCallee ? { resolveCallee } : undefined);
  return settled?.status === "ok" ? settled.definition : null;
};

/** File import aliases yield to closer lexical bindings unless a language policy says otherwise. */
export function moduleAliasIsUnshadowed(use: BareNameUse): boolean {
  const policy = nameLookupPolicyFor(use.parsed.sup.id);
  if (policy.shadowsModuleAlias?.(use)) return false;
  const closestBinding = findClosestScopeBinding(use.scopeIndex, use.name, use.node, use.parsed.sup);
  if (policy.moduleAliasIsUnshadowed) {
    return policy.moduleAliasIsUnshadowed({ use, lookupName: use.name, closestBinding });
  }
  return fileBindingIsUnshadowed(use.scopeIndex, closestBinding);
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
  const { parsed } = use;
  const { sup } = parsed;
  return resolveScopedName(use, nameLookupPolicyFor(sup.id), resolveBareName, jvmTypeOnly);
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
