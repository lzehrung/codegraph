/** C and C++ additions to the shared name lookup order. */
import { cTagRole } from "../../languages/definitions/c.js";
import type { SyntaxNodeLike } from "../../languages/types.js";
import { sliceText } from "../../util/ast.js";
import { cppQualifiedTextSegments } from "../../graphs/symbol-graph-detailed/receiver-calls.js";
import { cppMemberInitializerName, cppUsingQualifiedName } from "../../languages/definitions/cpp.js";
import {
  AMBIGUOUS_CPP_OVERLOAD_REASON,
  AMBIGUOUS_CPP_USING_DECLARATION_REASON,
  AMBIGUOUS_CPP_USING_DIRECTIVE_REASON,
  AMBIGUOUS_STAR_IMPORT_REASON,
  UNRESOLVED_QUALIFIED_TYPE_REASON,
} from "../ambiguous-resolution.js";
import {
  cppBaseNameMayExpand,
  cppClassDeclaresSpecialMember,
  cppIsNamespaceDeclarationName,
  cppLocalQualifiedMemberContainer,
  cppNameMayNameImplicitMember,
  cppQualifiedNameThroughVisiblePrefix,
  cppStarImportClosure,
  cppUsingDeclarationTarget,
  resolveCppCallableBindings,
  resolveCppCollidingBinding,
  resolveCppEnclosingEnumerator,
  resolveCppMacroStatement,
  resolveCppTypeName,
  resolveCppVisibleExportedType,
  resolveCppUsingDirectiveName,
  resolveVisibleCppCallableName,
  resolveCppVisibleStaticCallableName,
  cppNestedClass,
  resolveCppQualifiedMemberContainer,
} from "../navigation-cpp.js";
import { cppConstructorCallName, cppNameAfterScope, cppTypeOnlyName } from "../scope-binding-policies/cpp-binding.js";
import { cppNamedImportStage } from "../name-import-stages/c-family.js";
import { okGoToResult } from "../navigation-provenance.js";
import { moduleLocalDefinitionsNamed } from "../navigation-resolve.js";
import type { ParsedFileContext } from "../parse-context.js";
import { createLoadingParsedFileProvider, withParsedFiles } from "../parsed-cache.js";
import { resolveScopedName } from "../scoped-name-resolution.js";
import type { ScopeIndex } from "../scope-types.js";
import { SymbolKind, type GoToResult, type ModuleIndex, type ProjectIndex, type SymbolDef } from "../types.js";
import { definitionWithoutDeferredSteps } from "../name-resolution-types.js";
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
const AMBIGUOUS_CPP_NAMESPACE_TYPE_REASON = "No unique C++ type in the enclosing namespaces";

/** A qualified name (`ns::f`, `Box::make`) names a namespace or static member directly. */
function lookupCppQualifiedName(use: BareNameUse, qualifiedName: string): GoToResult | undefined {
  const { index, mod, file, node, scopeIndex, parsed } = use;
  // A qualifier or written type names a class, enum, alias or namespace, never a function. A specialization is not
  // its template, so a project specialization of `std::is_integral` does not answer for the standard template.
  if (cppTypeOnlyName(node)) {
    const loader = loadParsed(use);
    const type = resolveCppVisibleExportedType(
      index,
      mod,
      qualifiedName,
      node,
      parsed.tree,
      loader,
      use.cppIncludeOffsets,
    );
    if (type === null) return { status: "not_found", reason: AMBIGUOUS_CPP_NAMESPACE_TYPE_REASON };
    return type ? okGoToResult(index, type, { resolution: "exact", confidence: "high" }) : undefined;
  }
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

/** At the qualifier itself, return an indexed namespace reopening, not a lexical name recovered from a macro. */
function lookupCppStandardNamespace(use: BareNameUse): GoToResult | undefined {
  const { index, mod, file, parsed, node, files } = use;
  if (node.type !== "namespace_identifier" || parsed.sup.normalizeIdentifier(node.text) !== "std") return undefined;
  const local = mod.exports.find(
    (entry) =>
      entry.type === "local" &&
      parsed.sup.normalizeIdentifier(entry.exportedAs) === "std" &&
      entry.target.kind === SymbolKind.Class,
  );
  const imported = local ? undefined : cppNamedImportStage(index, mod, file, parsed.sup, "std");
  const importedDefinition = imported?.status === "ok" ? imported.definition : undefined;
  const definition = local?.type === "local" ? local.target : importedDefinition;
  const start = definition?.range.start.index;
  if (!definition || start === undefined) return undefined;
  const declared = files.get(definition.file)?.tree.rootNode.descendantForIndex(start, start);
  if (!declared || !cppIsNamespaceDeclarationName(declared)) return undefined;
  return imported ?? okGoToResult(index, definition, { resolution: "exact", confidence: "high" });
}

const CPP_CONSTRUCTOR_CALL_REASON = "No proven C++ constructor for this call";
const CPP_RECOVERED_NAME_REASON = "No proven C++ name in recovered syntax";

/** A recovered value or callable declaration cannot prove a type use. */
function cppRecoveredTypeBinding(use: BareNameUse, definition: SymbolDef): boolean {
  if (use.node.type !== "type_identifier") return false;
  if (definition.kind !== SymbolKind.Variable && definition.kind !== SymbolKind.Function) return false;
  const index = definition.range.start.index;
  if (index === undefined) return false;
  const name = use.files.get(definition.file)?.tree.rootNode.descendantForIndex(index, index);
  if (definition.kind === SymbolKind.Variable) {
    const declarator = name?.parent?.type === "init_declarator" ? name.parent : name;
    return declarator?.parent?.type === "declaration" && declarator.previousSibling?.type === "ERROR";
  }
  const qualified = name?.parent;
  if (qualified?.type !== "qualified_identifier") return false;
  const declarator = qualified.parent;
  if (declarator?.type !== "function_declarator" || declarator.parent?.type !== "declaration") return false;
  const terminator = declarator.nextSibling;
  return terminator?.type === ";" && terminator.startIndex === terminator.endIndex;
}

/**
 * A constructor call (`T(args)`, `new T`, `T{...}`, `: Base(args)`) names a constructor. An answer that reaches only the
 * class is no answer when the class declares constructors; a class without one keeps its implicit ones at the class.
 */
function cppConstructorCallAnswer<T extends NameResolution>(use: BareNameUse, resolved: T): T | GoToResult {
  if (resolved.status !== "ok" || resolved.definition.kind !== SymbolKind.Class || !cppConstructorCallName(use.node)) {
    return resolved;
  }
  const { definition } = resolved;
  const parsed = use.files.get(definition.file);
  const declares = !!parsed && cppClassDeclaresSpecialMember(definition, parsed.tree, parsed.source, parsed.sup, true);
  return declares ? { status: "not_found", reason: CPP_CONSTRUCTOR_CALL_REASON } : resolved;
}

/** Qualifier lookup is lexical before the direct textual path can name a global declaration. */
export function resolveCppQualifiedName(use: BareNameUse): GoToResult | undefined {
  const resolved = lookupCppQualifiedPath(use);
  return resolved && cppConstructorCallAnswer(use, resolved);
}

function lookupCppQualifiedPath(use: BareNameUse): GoToResult | undefined {
  let { name } = use;
  const path = use.node.parent;
  if (
    !name.includes("::") &&
    path?.type === "template_type" &&
    path.parent?.type === "qualified_identifier" &&
    path.childForFieldName("name")?.id === use.node.id &&
    cppTypeOnlyName(use.node)
  ) {
    let qualified = path.parent;
    while (qualified.parent?.type === "qualified_identifier") qualified = qualified.parent;
    name = cppQualifiedTextSegments(use.parsed.source.slice(qualified.startIndex, use.node.endIndex)).join("::");
  }
  if (use.node.type === "identifier") {
    const holder = path?.type === "qualified_identifier" ? path.parent : path;
    const recoveredQualifier =
      holder?.type === "ERROR" &&
      ((use.node.nextSibling ?? holder.nextSibling)?.type === "::" || holder.parent?.type === "dependent_name");
    const declarator = holder?.parent?.childForFieldName("declarator");
    const recoveredReturnType =
      holder?.type === "ERROR" &&
      holder.parent?.type === "function_definition" &&
      declarator &&
      holder.endIndex <= declarator.startIndex;
    const malformedDeclarator = holder?.type === "function_declarator" && holder.parent?.type === "ERROR";
    const malformedParameter =
      holder?.type === "argument_list" &&
      holder.parent?.parent?.type === "ERROR" &&
      use.node.nextSibling?.type === "ERROR";
    const brokenReferenceType =
      holder?.type === "binary_expression" &&
      use.node.nextSibling?.type === "&" &&
      use.node.nextSibling.nextSibling?.type === "ERROR";
    if (recoveredQualifier || recoveredReturnType || malformedDeclarator || malformedParameter || brokenReferenceType) {
      return { status: "not_found", reason: CPP_RECOVERED_NAME_REASON };
    }
  }
  if (
    path?.type === "qualified_identifier" &&
    path.parent?.type !== "qualified_identifier" &&
    path.childForFieldName("scope")?.id === use.node.id
  ) {
    // At the first qualifier, an in-scope local class wins over the file-wide member lookup.
    const local = cppLocalQualifiedMemberContainer(use.mod, path, undefined, use.scopeIndex, use.parsed);
    if (local) return okGoToResult(use.index, local, { resolution: "exact", confidence: "high" });
    if (local === null) return { status: "not_found", reason: "No matching C++ local member owner" };
    const standard = lookupCppStandardNamespace(use);
    if (standard) return standard;
  }
  if (!name.includes("::")) return undefined;
  const declared = cppQualifiedDeclaration(use);
  if (declared) return okGoToResult(use.index, declared, { resolution: "exact", confidence: "high" });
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
    const qualified = lookupCppQualifiedName(use, rewritten);
    if (qualified) return qualified;
    return { status: "not_found", reason: "No matching C++ declaration in the visible qualifier" };
  }
  return lookupCppQualifiedName(use, name);
}

/** A qualified declaration token can name itself without selecting among its same-arity siblings. */
function cppQualifiedDeclaration({ index, file, node, parsed }: BareNameUse): SymbolDef | null {
  if (node.type !== "identifier" || !parsed.sup.isDeclarationName?.(node) || cppUsingQualifiedName(node)) return null;
  const atName = (def: SymbolDef | null): def is SymbolDef =>
    def?.range.start.index === node.startIndex && def.range.end.index === node.endIndex;
  const indexed = moduleLocalDefinitionsNamed(index, file, node.text).find(atName);
  return indexed?.kind === SymbolKind.Function ? indexed : null;
}

/** `using ns::f;` binds the name to that namespace member. */
function fromCppUsingDeclaration({ use, closestBinding }: NameLookupState): GoToResult | undefined {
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
}

export const cppLookupPolicy: NameLookupPolicy = {
  namedImports: cppNamedImportStage,
  beforeLexical(use) {
    if (use.node.parent?.type === "macro_statement") {
      const def = resolveCppMacroStatement(use);
      if (def) return okGoToResult(use.index, def, { resolution: "exact", confidence: "high" });
      return { status: "not_found", reason: "No unique visible C++ macro definition" };
    }
    const qualified = resolveCppQualifiedName(use);
    if (qualified !== undefined) return qualified;
    if (cppBaseNameMayExpand(use)) return { status: "not_found", reason: "Unexpanded C++ base macro" };
    // An unproven base using-declaration does not name the enclosing class's same-named overload.
    if (cppUsingQualifiedName(use.node, "class")) {
      return { status: "not_found", reason: UNRESOLVED_QUALIFIED_TYPE_REASON };
    }
    // The class name in `~Foo` names the destructor that the declarator declares, never a constructor.
    const destructor = use.node.parent?.type === "destructor_name" ? use.node.parent : null;
    const declared =
      destructor &&
      use.mod.locals.find(
        (def) => def.range.start.index === destructor.startIndex && def.range.end.index === destructor.endIndex,
      );
    if (declared) return okGoToResult(use.index, declared, { resolution: "exact", confidence: "high" });
    return undefined;
  },

  fromClosestBinding(state) {
    if (cppMemberInitializerName(state.use.node)) return undefined;
    return fromCppUsingDeclaration(state);
  },

  wrapRest(state, unguardedRest) {
    const rest = (): NameResolution | null => {
      const resolved = unguardedRest();
      if (resolved?.status === "ok" && cppRecoveredTypeBinding(state.use, resolved.definition)) {
        return { status: "not_found", reason: CPP_RECOVERED_NAME_REASON };
      }
      return resolved && cppConstructorCallAnswer(state.use, resolved);
    };
    const { use, closestBinding } = state;
    const { node, scopeIndex } = use;
    if (cppMemberInitializerName(node)) {
      const owner = node.parent?.parent?.parent;
      const bindingNode = closestBinding?.node;
      const bindsConstructorLocal =
        closestBinding?.kind === "local" &&
        owner?.type === "function_definition" &&
        bindingNode &&
        bindingNode.startIndex >= owner.startIndex &&
        bindingNode.endIndex <= owner.endIndex;
      const bindsValue = closestBinding?.kind === "param" || bindsConstructorLocal;
      return {
        status: "deferred",
        request: { kind: "cpp-member-initializer" },
        fallback: bindsValue
          ? { status: "not_found", reason: "No matching C++ member initializer field" }
          : (fromCppUsingDeclaration(state) ?? rest()),
      };
    }
    // Inside a member function, a member of its class (or a proven base) hides a same-named namespace-scope name;
    // parameters, function locals, and lambda init-captures still win.
    const fileScopeOrUnbound =
      !closestBinding || scopeIndex.allScopes[0]?.map.get(closestBinding.canonicalName) === closestBinding;
    if (!fileScopeOrUnbound || !cppNameMayNameImplicitMember(node, use.parsed)) return rest();
    return {
      status: "deferred",
      request: { kind: "cpp-implicit-member" },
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
    // A written type or qualifier names a type or namespace, never a function: one that a namespace around the use
    // declares in another file, or that a using-directive in scope nominates. That unqualified lookup never reaches a
    // name after `::` (`ns::Box<T>`).
    if (cppTypeOnlyName(node)) {
      const type = cppNameAfterScope(node)
        ? undefined
        : resolveCppTypeName(index, mod, name, node, parsed, loadParsed(use), use.cppIncludeOffsets);
      if (type === null) return { status: "not_found", reason: AMBIGUOUS_CPP_NAMESPACE_TYPE_REASON };
      return type ? okGoToResult(index, type, { resolution: "exact", confidence: "high" }) : undefined;
    }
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
    if (directed === undefined) {
      const enumerator =
        !closestBinding && node.type === "identifier" && !cppNameAfterScope(node) && resolveCppEnclosingEnumerator(use);
      return enumerator ? okGoToResult(index, enumerator, { resolution: "import", confidence: "high" }) : undefined;
    }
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

function resolveCppName(use: BareNameUse): NameResolution | null {
  return resolveScopedName(use, cppLookupPolicy, resolveCppName);
}

/** Read a C++ type token without running deferred expression-member steps. */
export async function resolveCppPositionedType(
  index: ProjectIndex,
  mod: ModuleIndex,
  parsed: ParsedFileContext,
  scopeIndex: ScopeIndex,
  specifier: SyntaxNodeLike,
): Promise<SymbolDef | null> {
  const files = createLoadingParsedFileProvider(index, { file: mod.file, parsed });
  const resolve = async (node: SyntaxNodeLike, name: string) => {
    const use = { index, mod, file: mod.file, parsed, scopeIndex, files, node, name };
    return definitionWithoutDeferredSteps(await withParsedFiles(files, () => resolveCppName(use)));
  };
  let node = specifier;
  while (node.type === "qualified_identifier" || node.type === "template_type") {
    const name = node.childForFieldName("name");
    if (!name) return null;
    node = name;
  }
  if (specifier.type !== "qualified_identifier") return resolve(node, sliceText(node, parsed.source));
  const path = cppQualifiedTextSegments(sliceText(specifier, parsed.source));
  const definition = await resolve(node, path.join("::"));
  if (definition) return definition;
  // The scoped lookup finds namespace members. For `Outer::Base` in a class, find `Outer` here, then look inside it.
  if (specifier.child(0)?.type === "::") return resolveCppQualifiedMemberContainer(index, mod, path);
  const [leading = specifier] = specifier.namedChildren;
  for (let length = path.length - 1; length; length -= 1) {
    const outer = await resolve(leading, path.slice(0, length).join("::"));
    if (outer) return cppNestedClass(index, mod, outer, path.slice(length));
  }
  return null;
}
