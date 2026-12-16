/** C and C++ additions to the shared name lookup order. */
import { cTagRole } from "../../languages/definitions/c.js";
import {
  AMBIGUOUS_CPP_OVERLOAD_REASON,
  AMBIGUOUS_CPP_USING_DECLARATION_REASON,
  AMBIGUOUS_CPP_USING_DIRECTIVE_REASON,
  AMBIGUOUS_STAR_IMPORT_REASON,
} from "../ambiguous-resolution.js";
import { receiverSyntaxDeps } from "../../graphs/symbol-graph-detailed/receiver-calls.js";
import { cppOutOfLineOwnerPath } from "../member-lookup-policies/cpp-receiver.js";
import {
  cppLocalQualifiedMemberContainer,
  cppQualifiedNameThroughVisiblePrefix,
  cppStarImportClosure,
  cppUsingDeclarationTarget,
  resolveCppCallableBindings,
  resolveCppCollidingBinding,
  resolveCppUsingDirectiveName,
  resolveVisibleCppCallableName,
  resolveCppVisibleStaticCallableName,
} from "../navigation-cpp.js";
import { cppNamedImportStage } from "../name-import-stages/c-family.js";
import { okGoToResult } from "../navigation-provenance.js";
import type { ParsedFileContext } from "../parse-context.js";
import type { GoToResult } from "../types.js";
import type { BareNameUse, NameLookupPolicy, NameLookupState, NameResolution } from "../name-resolution-types.js";

const loadParsed =
  (use: BareNameUse) =>
  (file: string): ParsedFileContext | null =>
    use.files.get(file);

/** Several included declarations of one name may be one callable; navigation recovers that. */
function deferIncludedStarRecovery(
  state: NameLookupState,
  resolved: GoToResult | null,
  cNamespace: "tag" | "ordinary" | undefined,
): NameResolution | null | undefined {
  if (resolved?.status !== "not_found" || resolved.reason !== AMBIGUOUS_STAR_IMPORT_REASON) return undefined;
  return {
    status: "deferred",
    request: { kind: "c-included-star", lookupName: state.lookupName, cNamespace },
    fallback: resolved,
  };
}

const cNamespaceOf = (node: Parameters<NonNullable<NameLookupPolicy["cNamespace"]>>[0]): "tag" | "ordinary" =>
  cTagRole(node) ? "tag" : "ordinary";

export const cLookupPolicy: NameLookupPolicy = {
  cNamespace: cNamespaceOf,
  afterCrossModule: (state, resolved) => deferIncludedStarRecovery(state, resolved, cNamespaceOf(state.use.node)),
};

const AMBIGUOUS_CPP_NAMESPACE_ALIAS_REASON = "Ambiguous C++ namespace alias";

/** A qualified name (`ns::f`, `Box::make`) names a namespace or static member directly. */
function lookupCppQualifiedName(use: BareNameUse, qualifiedName: string): GoToResult | undefined {
  const { index, mod, file, node, scopeIndex, parsed } = use;
  const qualifiedBindings = scopeIndex.cppQualifiedFunctionBindings.get(qualifiedName);
  if (qualifiedBindings) {
    const selected = resolveCppCallableBindings(file, qualifiedBindings, node, parsed.source);
    if (!selected) return { status: "not_found", reason: AMBIGUOUS_CPP_OVERLOAD_REASON };
    return okGoToResult(index, selected, { resolution: "exact", confidence: "high" });
  }
  const visible = resolveVisibleCppCallableName(index, mod, qualifiedName, node, parsed.source, loadParsed(use));
  if (visible !== undefined) {
    if (!visible) return { status: "not_found", reason: AMBIGUOUS_CPP_OVERLOAD_REASON };
    return okGoToResult(index, visible, { resolution: "exact", confidence: "high" });
  }
  const staticMember = resolveCppVisibleStaticCallableName(
    index,
    mod,
    qualifiedName,
    node,
    parsed,
    loadParsed(use),
    use.cppIncludeOffsets,
  );
  if (staticMember !== undefined) {
    if (!staticMember) return { status: "not_found", reason: AMBIGUOUS_CPP_OVERLOAD_REASON };
    return okGoToResult(index, staticMember, { resolution: "exact", confidence: "high" });
  }
  return cppNamedImportStage(index, mod, file, parsed.sup, qualifiedName) ?? undefined;
}

/** Qualifier lookup is lexical before the direct textual path can name a global declaration. */
export function resolveCppQualifiedName(use: BareNameUse): GoToResult | undefined {
  const { name } = use;
  if (!name.includes("::")) return undefined;
  const path = use.node.parent;
  if (
    path?.type === "qualified_identifier" &&
    path.parent?.type !== "qualified_identifier" &&
    path.childForFieldName("scope")?.id === use.node.id
  ) {
    // At the first qualifier, an in-scope local class wins over the file-wide member lookup.
    const local = cppLocalQualifiedMemberContainer(use.mod, path, undefined, use.scopeIndex, use.parsed);
    if (local) return okGoToResult(use.index, local, { resolution: "exact", confidence: "high" });
    if (local === null) return { status: "not_found", reason: "No matching C++ local member owner" };
  }
  const rewritten = cppQualifiedNameThroughVisiblePrefix(
    use.index,
    use.mod,
    name,
    use.node,
    use.parsed.source,
    use.parsed.tree,
    loadParsed(use),
    use.cppIncludeOffsets,
  );
  if (rewritten === null) return { status: "not_found", reason: AMBIGUOUS_CPP_NAMESPACE_ALIAS_REASON };
  if (rewritten !== undefined) {
    return (
      lookupCppQualifiedName(use, rewritten) ?? {
        status: "not_found",
        reason: "No matching C++ declaration in the visible qualifier",
      }
    );
  }
  return lookupCppQualifiedName(use, name);
}

export const cppLookupPolicy: NameLookupPolicy = {
  beforeLexical: resolveCppQualifiedName,

  // `using ns::f;` binds the name to that namespace member.
  fromClosestBinding({ use, closestBinding }) {
    const { index, mod, file, node, parsed } = use;
    const target = closestBinding ? cppUsingDeclarationTarget(closestBinding, parsed.source) : undefined;
    if (!target) return undefined;
    const visible = resolveVisibleCppCallableName(index, mod, target, node, parsed.source, loadParsed(use));
    if (visible) return okGoToResult(index, visible, { resolution: "import", confidence: "high" });
    if (visible === undefined) {
      const resolved = cppNamedImportStage(index, mod, file, parsed.sup, target);
      if (resolved) return resolved;
    }
    return { status: "not_found", reason: AMBIGUOUS_CPP_USING_DECLARATION_REASON };
  },

  // Inside an out-of-line member definition, a member of the owner class (or its bases) hides a
  // same-named file-scope name; parameters and function locals still win.
  wrapRest({ use, closestBinding }, rest) {
    const { node, scopeIndex } = use;
    const fileScopeOrUnbound =
      !closestBinding || scopeIndex.allScopes[0]?.map.get(closestBinding.canonicalName) === closestBinding;
    const outOfLineBody = !!cppOutOfLineOwnerPath(node, use.parsed.source, use.parsed.sup, receiverSyntaxDeps);
    if (!fileScopeOrUnbound || !outOfLineBody || node.parent?.type !== "call_expression") return rest();
    return {
      status: "deferred",
      request: { kind: "cpp-out-of-line-member" },
      fallback: rest(),
      hidden: { status: "not_found", reason: "No matching C++ static member definition" },
    };
  },

  // Same-scope declarations with one name are one callable or an overload set chosen by arity.
  beforeLocal({ use, closestBinding }) {
    if (!closestBinding) return undefined;
    const collision = resolveCppCollidingBinding(use.file, closestBinding, use.node, use.parsed.source);
    if (collision === undefined) return undefined;
    if (!collision) return { status: "not_found", reason: AMBIGUOUS_CPP_OVERLOAD_REASON };
    return okGoToResult(use.index, collision, { resolution: "exact", confidence: "high" });
  },

  beforeCrossModule({ use, closestBinding }) {
    const { index, mod, node, name, parsed } = use;
    if (closestBinding?.kind === "function" && closestBinding.callable?.signature) {
      return { status: "not_found", reason: AMBIGUOUS_CPP_OVERLOAD_REASON };
    }
    const visible = resolveVisibleCppCallableName(index, mod, name, node, parsed.source, loadParsed(use));
    if (visible !== undefined) {
      if (!visible) return { status: "not_found", reason: AMBIGUOUS_CPP_OVERLOAD_REASON };
      return okGoToResult(index, visible, { resolution: "exact", confidence: "high" });
    }
    const directed = resolveCppUsingDirectiveName(
      index,
      mod,
      name,
      node,
      parsed,
      loadParsed(use),
      use.cppIncludeOffsets,
    );
    if (directed === undefined) return undefined;
    if (!directed) return { status: "not_found", reason: AMBIGUOUS_CPP_USING_DIRECTIVE_REASON };
    return okGoToResult(index, directed, { resolution: "import", confidence: "high" });
  },

  afterCrossModule: (state, resolved) => deferIncludedStarRecovery(state, resolved, undefined),

  // Visible callables and `using` directives read every file the includes reach.
  *preloadFiles(index, mod) {
    for (const imp of mod.imports) if (typeof imp.resolved === "string") yield imp.resolved;
    for (const reachable of cppStarImportClosure(index, mod)) yield reachable.file;
  },
};
