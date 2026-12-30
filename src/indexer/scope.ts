import { scopesOfText } from "../engine/text.js";
import { sliceText, toRange } from "../util/ast.js";
import { getNativeSyntaxTreeExecution } from "../native/tree-sitter-native.js";
import { ProjectedSyntaxTree } from "../native/projected-tree.js";
import { fileIdentityKey } from "../util/paths.js";
import { collectParseErrorRanges } from "./parse-errors.js";
import { getMemberAccessParts, isMemberAccessNode } from "../util/member-access.js";
import { declarationKindToBindingKind } from "./declarations.js";
import { callableIdentityForDeclaration, callableIdentityForGeneratedMember } from "./callable-identity.js";
import { callableIdentityPolicyFor } from "./callable-identity-policies/index.js";
import { cppSelectCallableBinding } from "./cpp-callables.js";
import { typescriptCallableCandidatesInContainer } from "./ts-callables.js";
import { cppQualifiedNameSegments, nearestMemberContainer } from "../graphs/symbol-graph-detailed/receiver-calls.js";
import { phpConstructorPromotedVariable } from "./navigation-php.js";
import { cScopeName, cTagRole } from "../languages/definitions/c.js";
import type { LanguageSupport } from "../languages.js";
import { generatedMembersIn } from "../languages/generated-members.js";
import {
  isValueNamespaceBinding,
  bindingCoversUse,
  bindingHiddenFromUse,
  headerParameterNamedLikeType,
  isDeclaredNameNode,
  isExplicitMethodCall,
  rejectsLexicalBindingAtSelector,
  laterLocalBlocksOuterUse,
  scopeAllowsUse,
  scopeIdentifierKey,
  scopeIsEmptyBody,
  scopeIsLocalGate,
  scopeNodesFor,
  type ScopeNodeRow,
} from "./scope-nodes.js";
import type { GeneratedMember, SyntaxNodeLike, SyntaxTreeLike } from "../languages/types.js";
import type { Range } from "../types.js";
import { SymbolKind, type ImportBinding, type ParseErrorRange, type SymbolDef } from "./types.js";
import type { Binding, BindingKind, Scope, ScopeIndex } from "./scope-types.js";
import { declaredNameNodes } from "./type-parameters.js";

export type { Binding, BindingKind, Scope, ScopeIndex };

/** A closer lexical binding hides a file alias unless that local holds the same module. */
export function fileBindingIsUnshadowed(scopeIndex: ScopeIndex, binding: Binding | null, aliasFrom?: string): boolean {
  return (
    !binding ||
    (!!binding.import && scopeIndex.allScopes[0]?.map.get(binding.canonicalName) === binding) ||
    (binding.kind === "local" && aliasFrom !== undefined && undefined === aliasFrom)
  );
}

const FUNCTION_DECLARATOR_NAME_TYPES: Record<string, true> = {
  identifier: true,
  field_identifier: true,
  destructor_name: true,
  operator_name: true,
};
function nestedFunctionDeclaratorName(node: SyntaxNodeLike): SyntaxNodeLike | null {
  let current: SyntaxNodeLike | null = node;
  for (let depth = 0; current && depth < 8; depth += 1) {
    if (FUNCTION_DECLARATOR_NAME_TYPES[current.type]) return current;
    current = current.childForFieldName("name");
  }
  return null;
}

function declaredNameNode(node: SyntaxNodeLike, row: ScopeNodeRow): SyntaxNodeLike | null {
  const directName = node.childForFieldName("name");
  if (directName) return directName;
  if (!row.functionNameTypes?.has(node.type)) return null;

  let current = node.childForFieldName("declarator");
  for (let depth = 0; current && depth < 8; depth += 1) {
    const name = current.childForFieldName("name");
    const declaredName = name ? nestedFunctionDeclaratorName(name) : nestedFunctionDeclaratorName(current);
    if (declaredName) return declaredName;
    current =
      current.childForFieldName("declarator") ??
      (current.type === "reference_declarator" ? (current.namedChildren[0] ?? null) : null);
  }
  return null;
}

function qualifiedCppIdentifierForName(nameNode: SyntaxNodeLike, boundary?: SyntaxNodeLike): SyntaxNodeLike | null {
  let current = nameNode.parent;
  while (current && current !== boundary) {
    if (current.type === "qualified_identifier") {
      const memberName = current.childForFieldName("name");
      const containsName =
        memberName && memberName.startIndex <= nameNode.startIndex && memberName.endIndex >= nameNode.endIndex;
      if (containsName && current.parent?.type !== "qualified_identifier") return current;
    }
    current = current.parent;
  }
  return null;
}

export function buildScopeIndexFromSource(
  file: string,
  source: string,
  support: LanguageSupport,
  imports: ImportBinding[] = [],
  opts?: {
    tree?: SyntaxTreeLike;
    locals?: readonly SymbolDef[];
    parseErrorRanges?: readonly ParseErrorRange[] | undefined;
  },
): ScopeIndex {
  const read = scopesOfText(file, source, support, imports, opts?.tree);
  if (read) return read;
  let tree = opts?.tree ?? null;
  if (!tree) {
    const nativeTreeExecution = getNativeSyntaxTreeExecution(source, support);
    if (nativeTreeExecution.tree) {
      tree = new ProjectedSyntaxTree(source, nativeTreeExecution.tree);
    }
  }
  if (!tree) {
    throw new Error(`Native parser unavailable for ${file}; scope reconstruction requires parser context.`);
  }

  const rootScope: Scope = {
    kind: "module",
    map: new Map(),
    node: tree.rootNode,
    parent: undefined,
  };
  const stack: Scope[] = [rootScope];
  const allScopes: Scope[] = [rootScope];
  const cppNamespaceMaps = new Map<string, Map<string, Binding>>();
  const cppNamespaceScopes = new Map<string, Scope>();
  const cppNamespacePath: string[] = [];
  const cppNamespacePathByMap = new WeakMap<Map<string, Binding>, string>();
  const extraBindings: Binding[] = [];
  const cppQualifiedMemberBindings = new Map<string, Binding[]>();
  const cppQualifiedMemberOccurrences = new Map<
    string,
    Array<{ node: SyntaxNodeLike; range: Range; fallback?: Binding }>
  >();
  const cppFunctionCollisionGroups = new Set<Binding[]>();
  const cppFunctionOccurrences: Array<{ binding: Binding; node: SyntaxNodeLike; range: Range }> = [];
  // Retain imported C tag forwards only when a later same-file declaration completes the tag.
  let cImportedForwardTags: Map<Binding, Binding> | undefined;
  const extraBindingSpans = new Set<string>();
  const bindingSpanKey = (binding: Binding): string => {
    const start = binding.def?.start.index;
    const end = binding.def?.end.index;
    return `${binding.canonicalName}:${start ?? ""}:${end ?? ""}`;
  };
  const preserveExtraBinding = (binding: Binding): void => {
    const key = bindingSpanKey(binding);
    if (extraBindingSpans.has(key)) return;
    extraBindingSpans.add(key);
    extraBindings.push(binding);
  };
  /**
   * Name nodes already registered before their construct's own scope was pushed. Keyed by source
   * span rather than `node.id`, which the projected tree leaves optional.
   */
  const preRegisteredNameSpans = new Set<string>();
  const nameSpanKey = (node: SyntaxNodeLike): string => `${node.startIndex}:${node.endIndex}`;

  const normalizeIdentifier = support.normalizeIdentifier;
  const row = scopeNodesFor(support.id);
  const bindingRules = row.bindingRules;
  const receiverProperty = bindingRules?.receiverProperty;
  const implicitReceiverName = bindingRules?.implicitReceiverName;
  const variablePrefix = bindingRules?.variablePrefix ?? "";
  const promotedBindings = bindingRules?.promotedBindings;
  const patternBinder = row.patternBinder;
  const registeredPatternNames = patternBinder && new WeakSet<SyntaxNodeLike>();
  const callableIdentityPolicy = callableIdentityPolicyFor(support.id);
  const indexedCallables = opts?.locals ? new Map<string, SymbolDef["callable"]>() : undefined;
  if (indexedCallables && opts?.locals) {
    for (const local of opts.locals) {
      if (local.kind === SymbolKind.Function && local.callable) {
        indexedCallables.set(`${local.range.start.index}:${local.range.end.index}`, local.callable);
      }
    }
  }
  const buildBinding = (nameNode: SyntaxNodeLike, kind: BindingKind, generated?: GeneratedMember): Binding => {
    const name = generated?.name ?? sliceText(nameNode, source);
    const def = toRange(nameNode);
    let callable: Binding["callable"];
    if (generated) {
      callable = callableIdentityForGeneratedMember({ file, name, range: def, arity: generated.arity });
    } else if (kind === "function") {
      callable =
        indexedCallables?.get(`${nameNode.startIndex}:${nameNode.endIndex}`) ??
        callableIdentityForDeclaration(
          { file, name, range: def, languageId: support.id, source, node: nameNode },
          callableIdentityPolicy,
        );
    }
    const binding: Binding = {
      name,
      canonicalName: scopeIdentifierKey(row, name, nameNode, normalizeIdentifier),
      kind,
      def,
      ...(callable ? { callable } : {}),
      node: nameNode,
      occurrences: [],
    };
    const conditionalParents = row.conditionalBindingParents;
    if (conditionalParents?.has(nameNode.parent?.type ?? "")) binding.conditionalVisibility = true;
    return binding;
  };

  const modules = row.inlineModules;
  /** Imports to follow, and uses to look up, once every module of the file is known. */
  const writtenImports: { scope: Scope; imp: ImportBinding; binding?: Binding }[] = [];
  const lateUses: { scope: Scope; node: SyntaxNodeLike; path: string[] | undefined }[] = [];
  const addImportBinding = (target: Scope, name: string, kind: BindingKind, importBinding: ImportBinding): void => {
    const binding: Binding = {
      name,
      canonicalName: normalizeIdentifier(name),
      kind,
      occurrences: [],
      import: importBinding,
    };
    const key =
      bindingRules?.usesTagNamespace && importBinding.kind === "named" && importBinding.cNamespace === "tag"
        ? cScopeName(binding.canonicalName, "tag")
        : binding.canonicalName;
    const { parent } = target;
    const first = modules && (target.map.get(key) ?? (parent?.kind === "function" ? parent.map.get(key) : undefined));
    if (first) {
      // The first of two imports keeps the name, as in the import lookup. `use a::b;` can stand next to `mod b;`, and
      // `use core::ptr;` in the body of a function leaves its parameter `ptr` in reach.
      if (first.earlierSameScope) binding.earlierSameScope = first.earlierSameScope;
      first.earlierSameScope = binding;
      return;
    }
    if (modules && importBinding.kind === "named") writtenImports.push({ scope: target, imp: importBinding, binding });
    target.map.set(key, binding);
  };
  const bindImport = (target: Scope, imp: ImportBinding): void => {
    if (imp.kind === "default") addImportBinding(target, imp.local, "importDefault", imp);
    else if (imp.kind === "named") addImportBinding(target, imp.local, "importNamed", imp);
    else if (imp.kind === "namespace") addImportBinding(target, imp.localNS, "namespace", imp);
    else if (modules && !(target.node.type === "declaration_list" && modules.opensParent(imp))) {
      (target.starImports ??= []).push(imp);
      writtenImports.push({ scope: target, imp });
    }
  };
  /** Imports written in a module body or a block, by the start of that node. */
  const innerImports = new Map<number, ImportBinding[]>();
  for (const imp of imports) {
    const owner = modules ? modules.importOwner(imp, tree.rootNode) : tree.rootNode;
    if (!owner) continue;
    const written = innerImports.get(owner.startIndex);
    if (!owner.parent) bindImport(rootScope, imp);
    else if (written) written.push(imp);
    else innerImports.set(owner.startIndex, [imp]);
  }

  const checksParseErrors =
    row.referenceVerificationRequiresParseError &&
    (!(tree instanceof ProjectedSyntaxTree) || tree.columns.kinds.includes("ERROR"));
  let errorRanges: readonly ParseErrorRange[] | undefined;
  if (checksParseErrors) {
    errorRanges = opts?.parseErrorRanges;
    if (!errorRanges && tree instanceof ProjectedSyntaxTree) errorRanges = collectParseErrorRanges(tree);
  }
  const referenceNeedsVerification =
    row.referenceVerificationRequiresParseError && !errorRanges?.length ? undefined : row.referenceNeedsVerification;
  const generatedMembers = generatedMembersIn(support, source);
  /** Covering-declaration names collected before a scope's body is walked, keyed by syntax node id. */
  const pendingNamesByNodeId = new Map<number, Set<string>>();
  const canDeferForward =
    !!row.wholeScopeKinds?.size || !!row.wholeScopeDeclarationTypes?.size || !!row.laterLocalBlocksOuterKinds?.size;
  const nodeById = (id: number): SyntaxNodeLike | undefined =>
    tree instanceof ProjectedSyntaxTree ? tree.nodeById(id) : undefined;
  const attachPendingNames = (scope: Scope): void => {
    const nodeId = scope.node.id;
    if (nodeId === undefined) return;
    const names = pendingNamesByNodeId.get(nodeId);
    if (names && names.size > 0) scope.pendingCoveringNames = names;
  };
  const idSet = new Set([...support.nodeTypes.identifier, ...(support.nodeTypes.shorthandPropertyIdentifier ?? [])]);
  const scopeDeclarationNames = support.scopeDeclarationNames;
  const typeOnlyParentTypes = row.typeOnlyParentTypes;
  let isTypeOnlyUse: (node: SyntaxNodeLike) => boolean;
  if (row.typeOnlyName) {
    isTypeOnlyUse = row.typeOnlyName;
  } else if (typeOnlyParentTypes) {
    isTypeOnlyUse = (node) => {
      const parent = node.parent;
      return !!parent && typeOnlyParentTypes.has(parent.type);
    };
  } else {
    isTypeOnlyUse = () => false;
  }

  const isParamNode = (node: SyntaxNodeLike): boolean => {
    let current: SyntaxNodeLike | null = node.parent;
    while (current) {
      if (row.parameterParents?.has(current.type)) return true;
      current = current.parent;
    }
    return false;
  };

  const declarationCoversScope = (nameNode: SyntaxNodeLike): boolean => {
    const types = row.wholeScopeDeclarationTypes;
    const memberTypes = row.wholeScopeMemberDeclarationTypes;
    if (!types && !memberTypes) return false;
    let current: SyntaxNodeLike | null = nameNode.parent;
    for (let depth = 0; current && depth < 8; depth += 1) {
      const functionScope = support.createsFunctionScope(current);
      if (functionScope) {
        const declaredName = current.childForFieldName("name");
        if (
          !declaredName ||
          declaredName.startIndex !== nameNode.startIndex ||
          declaredName.endIndex !== nameNode.endIndex
        )
          break;
      }
      if (types?.has(current.type)) return true;
      if (memberTypes?.has(current.type) && current.parent && row.memberContainerTypes?.has(current.parent.type)) {
        return true;
      }
      if (current.type === "variable_declarator" && current.parent && types?.has(current.parent.type)) return true;
      // A local inside a function is not the function's own declaration.
      if (functionScope || support.createsBlockScope(current)) break;
      current = current.parent;
    }
    return false;
  };

  const stealCoveredOccurrences = (target: Scope, binding: Binding, key: string): void => {
    if (!binding.coversEnclosingScope) return;
    const sources: Binding[] = [];
    const pushChain = (found: Binding | undefined): void => {
      let current = found;
      while (current && current !== binding) {
        sources.push(current);
        current = current.earlierSameScope;
      }
    };
    // A same-scope redeclaration keeps its own uses. Only an outer binding can be shadowed.
    let parent = target.parent;
    while (parent) {
      const found = parent.map.get(key);
      if (found) {
        pushChain(found);
        break;
      }
      parent = parent.parent;
    }
    const start = target.node.startIndex;
    const end = target.node.endIndex;
    const seen = new Set<Range[]>();
    for (const source of sources) {
      if (seen.has(source.occurrences)) continue;
      seen.add(source.occurrences);
      const occurrences = source.occurrences;
      let write = 0;
      let moved = 0;
      for (let index = 0; index < occurrences.length; index += 1) {
        const occurrence = occurrences[index]!;
        const occurrenceStart = occurrence.start.index;
        const occurrenceEnd = occurrence.end.index;
        if (
          occurrenceStart !== undefined &&
          occurrenceEnd !== undefined &&
          occurrenceStart >= start &&
          occurrenceEnd <= end
        ) {
          binding.occurrences.push(occurrence);
          moved += 1;
        } else {
          occurrences[write++] = occurrence;
        }
      }
      if (moved > 0) occurrences.length = write;
    }
  };

  const addBinding = (
    target: Scope,
    nameNode: SyntaxNodeLike,
    kind: BindingKind,
    generated?: GeneratedMember,
  ): void => {
    const binding = buildBinding(nameNode, kind, generated);
    const owner = generated ? nearestMemberContainer(nameNode) : null;
    if (owner) binding.generatedOwner = owner;
    if (row.wholeScopeKinds?.has(target.kind) || declarationCoversScope(nameNode)) {
      binding.coversEnclosingScope = true;
    }
    const tagRole = bindingRules?.usesTagNamespace ? cTagRole(nameNode) : undefined;
    const key = tagRole ? cScopeName(binding.canonicalName, "tag") : binding.canonicalName;
    if (tagRole === "reference") {
      const visible = lookup(binding.name, nameNode);
      if (visible) {
        visible.occurrences.push(binding.def!);
        return;
      }
    }
    const existing = target.map.get(key);
    if (tagRole === "forward" && existing?.import) {
      existing.occurrences.push(binding.def!);
      cImportedForwardTags ??= new Map();
      if (!cImportedForwardTags.has(existing)) cImportedForwardTags.set(existing, binding);
      return;
    }
    if (tagRole === "declaration" && existing?.import) {
      binding.occurrences = existing.occurrences;
      const forward = cImportedForwardTags?.get(existing);
      if (forward) {
        forward.occurrences = binding.occurrences;
        binding.earlierSameScope = forward;
      }
      binding.occurrences.push(binding.def!);
      preserveExtraBinding(existing);
    }
    if (tagRole && existing?.def) {
      if (existing.def.start.index === binding.def?.start.index) return;
      binding.occurrences = existing.occurrences;
      if (tagRole === "declaration" && existing.node && cTagRole(existing.node) !== "declaration") {
        binding.occurrences.push(existing.def);
        preserveExtraBinding(existing);
        // The forward tag remains visible from its declaration until this completion.
        binding.earlierSameScope = existing;
        target.map.set(key, binding);
        return;
      }
      binding.occurrences.push(binding.def!);
      preserveExtraBinding(binding);
      return;
    }
    if (kind === "function" && existing?.kind === "function") {
      if (bindingRules?.functionRedeclarations === "shared-occurrences") {
        // C prototypes and their definitions are declarations of one function. Keep each
        // declaration addressable while sharing the occurrence list collected for that name.
        binding.occurrences = existing.occurrences;
        preserveExtraBinding(binding);
        return;
      }
      if (bindingRules?.functionRedeclarations === "overload-group") {
        const collisions = existing.sameScopeFunctionBindings ?? [existing];
        collisions.push(binding);
        for (const collision of collisions) collision.sameScopeFunctionBindings = collisions;
        cppFunctionCollisionGroups.add(collisions);
        preserveExtraBinding(existing);
      }
      if (bindingRules?.functionRedeclarations === "signature-group") {
        const candidates = existing.sameScopeFunctionBindings ?? [existing];
        const collisions = typescriptCallableCandidatesInContainer(
          candidates,
          (candidate) => candidate.callable,
          binding.callable?.key,
        );
        if (collisions.includes(existing)) {
          let grouped: Binding[] = candidates;
          if (collisions !== candidates) grouped = [...collisions];
          grouped.push(binding);
          for (const collision of grouped) collision.sameScopeFunctionBindings = grouped;
          const existingRole = existing.callable?.role ?? "other";
          const nextRole = binding.callable?.role ?? "other";
          if (existingRole === "implementation" && nextRole === "signature") {
            preserveExtraBinding(binding);
            return;
          }
          if (existingRole === "signature" && nextRole === "implementation") {
            preserveExtraBinding(existing);
          } else if (existingRole === "signature" && nextRole === "signature") {
            preserveExtraBinding(binding);
            return;
          }
        }
      }
    }
    const sameSpan =
      !!existing?.def &&
      !!binding.def &&
      existing.def.start.index === binding.def.start.index &&
      existing.def.end.index === binding.def.end.index;
    // Pattern walks can register one name node twice. A second pass with a different kind is the
    // real classification (`module` is pre-registered as a class, then as a type) and replaces it.
    if (sameSpan && existing?.kind === kind) return;
    if (!sameSpan && existing && kind === "local" && !tagRole) {
      // Function-local bindings cover the whole function, so keep the first declaration.
    }
    // Preserving an overload as an extra binding must not hide it from earlier C++ uses.
    if (
      !sameSpan &&
      existing &&
      (!extraBindingSpans.has(bindingSpanKey(existing)) ||
        (bindingRules?.functionRedeclarations === "overload-group" &&
          kind === "function" &&
          existing.kind === "function"))
    ) {
      binding.earlierSameScope = existing;
    }
    target.map.set(key, binding);
    if (binding.coversEnclosingScope) target.pendingCoveringNames?.delete(binding.canonicalName);
    stealCoveredOccurrences(target, binding, key);
    const cppNamespace = cppNamespacePathByMap.get(target.map);
    if (bindingRules?.qualifiedFunctionNames && kind === "function" && cppNamespace) {
      const qualifiedKey = `${cppNamespace}::${binding.name}`;
      const qualifiedBindings = cppQualifiedMemberBindings.get(qualifiedKey) ?? [];
      qualifiedBindings.push(binding);
      cppQualifiedMemberBindings.set(qualifiedKey, qualifiedBindings);
    }
  };

  /**
   * The scope a declaration that is not a local variable binds in. The body of a Ruby class or module holds only its
   * own locals, so its methods, classes, and constants bind in the scope outside it, as they did before the body had a
   * scope of its own.
   */
  const nonLocalDeclarationScope = (name: SyntaxNodeLike): Scope | undefined => {
    const localOnly = row.localOnlyScopeTypes;
    const declarationOutsideScope = row.declarationOutsideScope;
    if (!localOnly && !declarationOutsideScope) return stack[stack.length - 1];
    for (let index = stack.length - 1; index >= 0; index -= 1) {
      const scope = stack[index]!;
      if (localOnly?.has(scope.node.type) || declarationOutsideScope?.(name, scope.node)) continue;
      return scope;
    }
    return rootScope;
  };

  const addDecl = (nameNode: SyntaxNodeLike, kind: BindingKind, generated?: GeneratedMember): void => {
    const target = nonLocalDeclarationScope(nameNode);
    if (target) addBinding(target, nameNode, kind, generated);
  };

  /** `type Name = T;` names nothing in an impl, and beside another `Name` each belongs to one build configuration. */
  const aliasYields = (alias: SyntaxNodeLike, nameNode: SyntaxNodeLike): boolean => {
    if (alias.type !== modules?.aliasDeclaration) return false;
    if (row.memberContainerTypes?.has(alias.parent?.parent?.type ?? "")) return true;
    const scope = stack[stack.length - 1] ?? rootScope;
    const rival = scope.map.get(normalizeIdentifier(sliceText(nameNode, source)));
    if (!rival || isValueNamespaceBinding(rival)) return false;
    if (rival.node?.parent?.type === alias.type) delete rival.def;
    return true;
  };

  const addHoistedDecl = (nameNode: SyntaxNodeLike, kind: BindingKind): void => {
    const target = [...stack].reverse().find((scope) => scope.kind === "function") ?? rootScope;
    const canonicalName = normalizeIdentifier(sliceText(nameNode, source));
    if (!target.map.has(canonicalName)) addBinding(target, nameNode, kind);
  };

  // Field-like declarations reached through the generic `scopeDeclarationNames`
  // hook (below) must land in the type's *enclosing* scope, not inside the
  // dedicated "type" scope a `typeScopeTypes` node pushes for isolating its own
  // type parameter: Go struct fields are accessed through a receiver from
  // anywhere in the file, unlike a type parameter, which is scoped to its own
  // declaration.
  const variableDeclarationScope = (): Scope => {
    const current = stack[stack.length - 1] ?? rootScope;
    return current;
  };

  const addVariableDecl = (nameNode: SyntaxNodeLike, kind: BindingKind): void => {
    addBinding(variableDeclarationScope(), nameNode, kind);
  };

  const addDeclSkippingTypeScope = (nameNode: SyntaxNodeLike, kind: BindingKind): void => {
    const target =
      [...stack]
        .reverse()
        .find(
          (scope) =>
            scope.kind !== "type" &&
            !row.localOnlyScopeTypes?.has(scope.node.type) &&
            !row.declarationOutsideScope?.(nameNode, scope.node),
        ) ?? rootScope;
    addBinding(target, nameNode, kind);
  };

  const lookup = (name: string, node?: SyntaxNodeLike, accept?: (binding: Binding) => boolean): Binding | undefined => {
    const normalizedName = node ? scopeIdentifierKey(row, name, node, normalizeIdentifier) : normalizeIdentifier(name);
    const canonicalName =
      bindingRules?.usesTagNamespace && node && cTagRole(node) ? cScopeName(normalizedName, "tag") : normalizedName;
    const methodCall = !!node && isExplicitMethodCall(row, node);
    const typeOnly = !!node && isTypeOnlyUse(node);
    // A gate between the use and a scope hides that scope's local variables.
    let crossedGate = false;
    for (let index = stack.length - 1; index >= 0; index--) {
      const scope = stack[index]!;
      if (scopeIsEmptyBody(scope)) {
        crossedGate = true;
        continue;
      }
      if (node && !scopeAllowsUse(row, scope, node)) continue;
      let hit = scope.map.get(canonicalName);
      while (hit) {
        const hidden = bindingHiddenFromUse(
          row,
          hit,
          node,
          methodCall,
          typeOnly,
          crossedGate,
          normalizeIdentifier,
          patternMayShadowInWalk,
        );
        if (!hidden && (!accept || accept(hit))) break;
        hit = hit.earlierSameScope;
      }
      if (hit) return hit;
      if (scopeIsLocalGate(scope)) crossedGate = true;
    }
    let root = rootScope.map.get(canonicalName);
    while (root) {
      const hidden = bindingHiddenFromUse(
        row,
        root,
        node,
        methodCall,
        typeOnly,
        crossedGate,
        normalizeIdentifier,
        patternMayShadowInWalk,
      );
      if (!hidden && (!accept || accept(root))) break;
      root = root.earlierSameScope;
    }
    return root;
  };

  const lookupOutsideFunctions = (name: string): Binding | undefined => {
    const canonicalName = `${variablePrefix}${normalizeIdentifier(name)}`;
    for (let index = stack.length - 1; index >= 0; index -= 1) {
      const scope = stack[index]!;
      if (scope.kind === "function") continue;
      const hit = scope.map.get(canonicalName);
      if (hit) return hit;
    }
    return rootScope.map.get(canonicalName);
  };

  const isImplicitReceiverPropertyName = (nameNode: SyntaxNodeLike): boolean => {
    if (!receiverProperty) return false;
    const parent = nameNode.parent;
    if (!parent || parent.type !== receiverProperty.accessType) return false;
    const property =
      parent.childForFieldName(receiverProperty.nameField) ??
      parent.namedChildren.find((child) => child.type === receiverProperty.fallbackNameType) ??
      null;
    if (!property || property.startIndex !== nameNode.startIndex || property.endIndex !== nameNode.endIndex) {
      return false;
    }
    const object = parent.childForFieldName(receiverProperty.receiverField) ?? parent.namedChildren[0] ?? null;
    if (!object || object.startIndex === property.startIndex) return false;
    return sliceText(object, source) === implicitReceiverName;
  };

  /** The default-value expression of a pattern node: a read of an enclosing name, never a name the pattern binds. */
  const patternDefaultValue = (pattern: SyntaxNodeLike): SyntaxNodeLike | null => {
    const field = row.patternDefaultValueFields?.[pattern.type];
    return field ? pattern.childForFieldName(field) : null;
  };

  /** A name the language never binds (the Go blank identifier) opens no declaration, whatever form spells it. */
  const bindsName = (name: SyntaxNodeLike): boolean => !row.acceptLocalCapture || row.acceptLocalCapture(name);

  const addPatternDecls = (
    pattern: SyntaxNodeLike,
    kind: BindingKind,
    addBindingToScope: (nameNode: SyntaxNodeLike, kind: BindingKind) => void = addDecl,
  ): void => {
    const registerPattern = patternBinder?.(pattern);
    if (registerPattern) {
      const names = registeredPatternNames!;
      const target = stack[stack.length - 1] ?? rootScope;
      registerPattern((name, alternatives, incomplete) => {
        addBindingToScope(name, kind);
        names.add(name);
        if (!alternatives?.length && !incomplete) return;
        const key = scopeIdentifierKey(row, sliceText(name, source), name, normalizeIdentifier);
        const binding = target.map.get(key);
        if (!binding) return;
        if (incomplete) binding.occurrencesComplete = false;
        for (const alternative of alternatives ?? []) {
          names.add(alternative);
          binding.occurrences.push(toRange(alternative));
        }
      });
      // The caller skips the parameter list after registration. Its annotations, constructors and
      // constant patterns are still reads; registered binding tokens are not scanned as uses.
      if (kind === "param") walk(pattern);
      return;
    }
    if (pattern.type === "property_promotion_parameter" && phpConstructorPromotedVariable(pattern, source)) {
      return;
    }
    if (idSet.has(pattern.type)) {
      if (!row.acceptLocalCapture || row.acceptLocalCapture(pattern)) addBindingToScope(pattern, kind);
      return;
    }
    // The names inside a parameter list are registered here and the list itself is not walked afterwards, so the reads
    // in a pattern (a type annotation or a default value) are walked here. A variable declaration is walked later.
    const defaultNode = patternDefaultValue(pattern);
    // Parameter type and default-value fields are reads, not additional bound names.
    if (row.destructuringTypeFieldTypes?.has(pattern.type)) {
      const nameNode = pattern.childForFieldName("name");
      if (nameNode && bindingRules?.nameOnlyPatternTypes?.has(pattern.type)) {
        addPatternDecls(nameNode, kind, addBindingToScope);
        // C# defaults have no value field: every named child other than the name is a read.
        const functionScope = kind === "param" ? stack.pop() : undefined;
        for (const child of pattern.namedChildren) {
          if (child.id !== nameNode.id) walk(child);
        }
        if (functionScope) stack.push(functionScope);
        return;
      }
      const typeNode = pattern.childForFieldName("type");
      const typeIsBinding = !!typeNode && typeNode.type === row.destructuringTypeFieldBindingTypes?.[pattern.type];
      for (const child of pattern.namedChildren) {
        if (typeNode && !typeIsBinding && child.id === typeNode.id) continue;
        if (defaultNode && child.id === defaultNode.id) continue;
        addPatternDecls(child, kind, addBindingToScope);
      }
      if (typeNode && !typeIsBinding) walk(typeNode);
      if (defaultNode && kind === "param") walk(defaultNode);
      return;
    }
    for (const child of pattern.namedChildren) {
      if (defaultNode && child.id === defaultNode.id) continue;
      addPatternDecls(child, kind, addBindingToScope);
    }
    if (defaultNode && kind === "param") walk(defaultNode);
  };

  const isAwaitedDynamicImport = (node: SyntaxNodeLike | null): boolean => {
    if (!node || node.type !== "await_expression") return false;
    const call = node.namedChildren.find((child) => child.type === "call_expression");
    if (!call) return false;
    const callee = call.childForFieldName("function") ?? call.child(0);
    return callee?.type === "import";
  };

  const hasImportBinding = (nameNode: SyntaxNodeLike): boolean => {
    const name = normalizeIdentifier(sliceText(nameNode, source));
    const binding = rootScope.map.get(name);
    return (
      !!binding && (binding.kind === "importDefault" || binding.kind === "importNamed" || binding.kind === "namespace")
    );
  };

  const isScopedEnumeratorName = (node: SyntaxNodeLike): boolean => {
    const scopedEnum = row.scopedEnum;
    if (!scopedEnum || !node.parent || !row.enumMemberTypes?.has(node.parent.type)) return false;
    let current = node.parent.parent;
    while (current) {
      if (scopedEnum.enumDeclarationTypes.has(current.type)) {
        return scopedEnum.scopedKeywordPattern.test(sliceText(current, source));
      }
      current = current.parent;
    }
    return false;
  };

  const addUnsupportedRequirePatternDecls = (
    pattern: SyntaxNodeLike,
    addBindingToScope: (nameNode: SyntaxNodeLike, kind: BindingKind) => void = addDecl,
  ): void => {
    if (idSet.has(pattern.type)) {
      if (!hasImportBinding(pattern)) addPatternDecls(pattern, "local", addBindingToScope);
      return;
    }
    addPatternDecls(pattern, "local", addBindingToScope);
    return;
  };

  const addVariableDeclarations = (
    node: SyntaxNodeLike,
    addBindingToScope: (nameNode: SyntaxNodeLike, kind: BindingKind) => void = addDecl,
  ): void => {
    if (row.patternBindingTypes?.has(node.type)) {
      const pattern = node.childForFieldName("pattern") ?? node.childForFieldName("name");
      if (pattern) addPatternDecls(pattern, "local", addBindingToScope);
      return;
    }
    const nameless = row.namelessVariableDeclaration;
    if (nameless?.declarationTypes.has(node.type)) {
      // Zig's grammar has no name field. The first identifier is the declaration;
      // later identifiers belong to the initializer. Keep an @import declaration's
      // existing namespace binding because it carries the resolved target.
      const name = node.namedChildren.find((child) => idSet.has(child.type));
      const isImportDeclaration =
        name !== undefined && hasImportBinding(name) && nameless.importCallPattern.test(sliceText(node, source));
      if (name && !isImportDeclaration) addBindingToScope(name, "local");
      return;
    }
    for (const child of node.namedChildren) {
      if (row.variableDeclaratorTypes?.has(child.type)) {
        const name = child.childForFieldName("name");
        const value = child.childForFieldName("value");
        if (name) {
          if (isAwaitedDynamicImport(value)) {
            addUnsupportedRequirePatternDecls(name, addBindingToScope);
          } else addPatternDecls(name, "local", addBindingToScope);
        }
      } else if (row.assignmentIdentifierTypes?.has(child.type) && row.assignmentDeclarationTypes?.has(node.type)) {
        const left = node.childForFieldName("left");
        // `y = x` names both identifiers. Only the left-hand side declares; the right-hand side
        // is a use and must not become a same-scope binding that hides the real declaration.
        if (left && (left.startIndex !== child.startIndex || left.endIndex !== child.endIndex)) continue;
        if (!row.acceptLocalCapture || row.acceptLocalCapture(child)) addBindingToScope(child, "local");
      }
    }
  };

  /** Declares the patterns a statement binds as locals: in the scope it just opened, or hoisted into its function. */
  const declareStatementPatterns = (node: SyntaxNodeLike, hoisting: boolean): void => {
    const patterns = row.statementDeclarations?.(node, hoisting);
    if (!patterns) return;
    const addBindingToScope = hoisting ? addHoistedDecl : addDecl;
    for (const pattern of patterns) addPatternDecls(pattern, "local", addBindingToScope);
  };

  const rememberPatternNames = (pattern: SyntaxNodeLike, names: Set<string>): void => {
    if (idSet.has(pattern.type)) {
      names.add(normalizeIdentifier(sliceText(pattern, source)));
      return;
    }
    const defaultNode = patternDefaultValue(pattern);
    if (row.destructuringTypeFieldTypes?.has(pattern.type)) {
      const typeNode = pattern.childForFieldName("type");
      const typeIsBinding = !!typeNode && typeNode.type === row.destructuringTypeFieldBindingTypes?.[pattern.type];
      for (const child of pattern.namedChildren) {
        if (typeNode && !typeIsBinding) {
          const sameTypeField = child.startIndex === typeNode.startIndex && child.endIndex === typeNode.endIndex;
          if (sameTypeField) continue;
        }
        if (defaultNode && child.id === defaultNode.id) continue;
        rememberPatternNames(child, names);
      }
      return;
    }
    for (const child of pattern.namedChildren) {
      if (defaultNode && child.id === defaultNode.id) continue;
      rememberPatternNames(child, names);
    }
  };

  const isMemberFunction = (node: SyntaxNodeLike): boolean => {
    if (row.memberFunctionTypes?.has(node.type)) {
      return true;
    }
    const containers = row.memberContainerTypes;
    if (!containers) return false;
    for (let current = node.parent; current; current = current.parent) {
      if (containers.has(current.type)) {
        // A method's suite may own an unambiguous direct def without making it a class member.
        return true;
      }
    }
    return false;
  };

  const canonicalUseName = (name: string, node: SyntaxNodeLike): string => {
    const normalized = scopeIdentifierKey(row, name, node, normalizeIdentifier);
    if (receiverProperty && isImplicitReceiverPropertyName(node)) return `${variablePrefix}${normalized}`;
    return bindingRules?.usesTagNamespace && cTagRole(node) ? cScopeName(normalized, "tag") : normalized;
  };

  const scopeOwnsBinding = (scope: Scope, canonical: string, binding: Binding): boolean => {
    let current = scope.map.get(canonical);
    while (current) {
      if (current === binding) return true;
      current = current.earlierSameScope;
    }
    return false;
  };

  /** Whether a scope between `scope` and `receiver` holds `binding` (a Python def or class name lives in its block). */
  const scopeBetweenOwnsBinding = (scope: Scope, receiver: Scope, canonical: string, binding: Binding): boolean => {
    for (let between = scope.parent; between && between !== receiver; between = between.parent) {
      if (scopeOwnsBinding(between, canonical, binding)) return true;
    }
    return false;
  };

  const deferToScope = (canonical: string, binding: Binding | undefined): Scope | undefined => {
    if (row.laterLocalBlocksOuterKinds) {
      for (let index = stack.length - 1; index >= 0; index -= 1) {
        const scope = stack[index]!;
        if (binding && scopeOwnsBinding(scope, canonical, binding)) return undefined;
        if (row.laterLocalBlocksOuterKinds.has(scope.kind)) return scope;
      }
    }
    if (!binding && canDeferForward) {
      for (let index = stack.length - 1; index >= 0; index -= 1) {
        const scope = stack[index]!;
        if (scopeCanGainCoveringBinding(scope)) return scope;
      }
    }
    return undefined;
  };

  const scopeCanGainCoveringBinding = (scope: Scope): boolean =>
    !!row.wholeScopeKinds?.has(scope.kind) ||
    !!row.laterLocalBlocksOuterKinds?.has(scope.kind) ||
    !!row.wholeScopeDeclarationTypes?.size;

  /** Uses that left a local scope gate while queued for a scope above it, so the locals of that scope are out of reach. */
  const gateCrossedUses = new Set<number>();

  const lookupCovering = (
    start: Scope | undefined,
    useNode: SyntaxNodeLike,
    canonical: string,
    receiverPropertyUse: boolean,
    crossedGateAtStart = false,
  ): Binding | undefined => {
    const useStart = useNode.startIndex;
    const methodCall = isExplicitMethodCall(row, useNode);
    const typeOnly = isTypeOnlyUse(useNode);
    let scope = start;
    // A gate between the use and a scope hides that scope's local variables. A use queued past its own scopes starts
    // above a gate it already left.
    let crossedGate = crossedGateAtStart;
    while (scope) {
      if (scopeIsEmptyBody(scope)) {
        crossedGate = true;
        scope = scope.parent;
        continue;
      }
      if (!scopeAllowsUse(row, scope, useNode)) {
        scope = scope.parent;
        continue;
      }
      if (!(receiverPropertyUse && scope.kind === "function")) {
        let binding = scope.map.get(canonical);
        while (
          binding &&
          (bindingHiddenFromUse(row, binding, useNode, methodCall, typeOnly, crossedGate, normalizeIdentifier) ||
            !bindingCoversUse(row, scope, binding, useStart, useNode, support, allScopes))
        ) {
          binding = binding.earlierSameScope;
        }
        if (binding) return binding;
      }
      if (laterLocalBlocksOuterUse(row, scope, canonical, useStart, normalizeIdentifier, useNode)) return undefined;
      if (scopeIsLocalGate(scope)) crossedGate = true;
      scope = scope.parent;
    }
    return undefined;
  };

  const attachOccurrence = (binding: Binding, useNode: SyntaxNodeLike): void => {
    if (rejectsLexicalBindingAtSelector(row, binding, useNode)) return;
    if (row.nonLexicalUse?.(useNode)) return;
    if (referenceNeedsVerification?.(useNode, errorRanges, imports, normalizeIdentifier)) {
      binding.occurrencesComplete = false;
      return;
    }
    const range = toRange(useNode);
    if (bindingRules?.functionRedeclarations === "overload-group" && binding.kind === "function") {
      cppFunctionOccurrences.push({ binding, node: useNode, range });
    } else {
      binding.occurrences.push(range);
    }
  };

  const queueUse = (scope: Scope, id: number): void => {
    let queued = scope.queuedUseIds;
    if (!queued) scope.queuedUseIds = queued = [];
    queued.push(id);
  };

  const closeScope = (scope: Scope): void => {
    const queued = scope.queuedUseIds;
    if (!queued) return;
    delete scope.queuedUseIds;
    let receiver: Scope | undefined;
    // Whether a gate lies between this scope and its receiver, which the queued uses leave with them.
    let skipsGate = false;
    receiver = scope.parent;
    // A class or module body holds only locals, which cover no earlier use, so a queued use climbs past it.
    while (receiver && (receiver.gate === "body" || !scopeCanGainCoveringBinding(receiver))) {
      if (scopeIsLocalGate(receiver)) skipsGate = true;
      receiver = receiver.parent;
    }
    for (let index = 0; index < queued.length; index += 1) {
      const id = queued[index]!;
      const useNode = nodeById(id);
      if (!useNode) continue;
      const receiverPropertyUse = !!receiverProperty && isImplicitReceiverPropertyName(useNode);
      const canonical = canonicalUseName(sliceText(useNode, source), useNode);
      const binding = lookupCovering(scope, useNode, canonical, receiverPropertyUse, gateCrossedUses.has(id));
      if (!binding) {
        if (laterLocalBlocksOuterUse(row, scope, canonical, useNode.startIndex, normalizeIdentifier, useNode)) continue;
        if (receiver) {
          if (skipsGate || scopeIsLocalGate(scope)) gateCrossedUses.add(id);
          queueUse(receiver, id);
        }
        continue;
      }
      // A scope the receiver search skipped can hold the binding; no binding the receiver gains can cover that use.
      if (
        receiver &&
        !scopeOwnsBinding(scope, canonical, binding) &&
        !scopeBetweenOwnsBinding(scope, receiver, canonical, binding)
      ) {
        if (skipsGate || scopeIsLocalGate(scope)) gateCrossedUses.add(id);
        queueUse(receiver, id);
        continue;
      }
      attachOccurrence(binding, useNode);
    }
  };

  /**
   * Binds the names a type's header parameter list declares (record components, primary-constructor parameters) in the
   * type's own scope, where its header and body read them and another type cannot.
   */
  const bindHeaderParameters = (declaration: SyntaxNodeLike): void => {
    const header = row.headerParameters;
    if (!header?.declarationTypes.has(declaration.type)) return;
    const list = declaration.namedChildren.find((child) => header.listTypes.has(child.type));
    for (const parameter of list?.namedChildren ?? []) {
      // A Java varargs component (`int... values`) keeps its name in a declarator.
      const name =
        parameter.childForFieldName("name") ??
        parameter.namedChildren.find((child) => child.type === "variable_declarator")?.childForFieldName("name");
      if (!name || !idSet.has(name.type)) continue;
      if (header.leavesTypeNamedUnbound && headerParameterNamedLikeType(parameter, name, support.normalizeIdentifier)) {
        continue;
      }
      addDecl(name, "param");
      preRegisteredNameSpans.add(nameSpanKey(name));
    }
  };

  /** Names whose uncertain reads found nothing; a wildcard import of a module further down can still bring them. */
  const missedReads = new Set<string>();
  const nameReads = row.unprovenNameReads?.((name, node, accept) => {
    const found = lookup(name, node, accept);
    if (!found && modules) missedReads.add(normalizeIdentifier(name));
    return found;
  });
  const patternMayShadowInWalk = nameReads?.patternMayShadow;

  const walk = (node: SyntaxNodeLike) => {
    if (node.startIndex === node.endIndex) return;
    const nodeType = node.type;
    const nameReadScope = nameReads?.scopeTypes[nodeType] ? nameReads : undefined;
    nameReadScope?.enter(node, nodeType);
    const parentType = node.parent?.type;
    const isIdentifierNode = idSet.has(nodeType);
    let scopedFunctionName: { node: SyntaxNodeLike; qualifiedKey: string } | null = null;
    let qualifiedNamespaceScope: Scope | undefined;
    // A name-registering node puts its name in the *current* (enclosing) scope before the push
    // below creates the node's own scope. C# local functions need that: they are callable from
    // sibling statements in the enclosing method, unlike a JS named function expression's
    // self-only visibility, which the language's `scopeDeclarationNames` hook handles instead.
    if (row.functionNameTypes?.has(nodeType)) {
      const name = declaredNameNode(node, row);
      if (name && bindsName(name) && (support.membersAreImplicitlyInScope || !isMemberFunction(node))) {
        // The declarator chain that carries a C-family function name also carries its parameter
        // list, so the child walk must still descend into it. Remember the exact name node instead
        // and skip only that node below, which keeps one binding per function without hiding
        // `function_declarator > parameter_list` from parameter registration.
        preRegisteredNameSpans.add(nameSpanKey(name));
        const qualifiedName = bindingRules?.qualifiedFunctionNames ? qualifiedCppIdentifierForName(name, node) : null;
        if (qualifiedName) {
          const qualifiedKey = cppQualifiedNameSegments(qualifiedName, source).join("::");
          const ownerKey = qualifiedKey.slice(0, qualifiedKey.lastIndexOf("::"));
          qualifiedNamespaceScope = cppNamespaceScopes.get(ownerKey);
          if (qualifiedNamespaceScope) {
            addBinding(qualifiedNamespaceScope, name, "function");
          } else {
            scopedFunctionName = { node: name, qualifiedKey };
          }
        } else if (parentType && bindingRules?.functionOutsideTypeScopeParents?.has(parentType)) {
          addDeclSkippingTypeScope(name, "function");
        } else {
          addDecl(name, "function");
        }
      }
    }
    // A method that a call generates (Ruby `attr_reader :name`) binds the way a `def` of that name does.
    if (generatedMembers) for (const member of generatedMembers(node)) addDecl(member.node, "function", member);
    if (row.classNameTypes?.has(nodeType)) {
      const exclusion = bindingRules?.classNameExclusion;
      let nameIsExcluded = false;
      if (exclusion) {
        const kind = node.childForFieldName(exclusion.field);
        let keyword = kind ? sliceText(kind, source).trim() : "";
        if (!keyword) {
          const first = node.child(0);
          keyword = first ? sliceText(first, source).trim() : "";
        }
        nameIsExcluded = keyword === exclusion.keyword;
      }
      if (!nameIsExcluded) {
        const name = node.childForFieldName("name");
        if (name) addDecl(name, "class");
      }
    }
    if (row.typeNameTypes?.has(nodeType)) {
      const name = node.childForFieldName("name");
      if (name && bindsName(name) && !aliasYields(node, name)) addDecl(name, "type");
    }
    if (row.enumMemberTypes?.has(nodeType)) {
      const name = node.childForFieldName("name");
      if (name) {
        if (row.enumMemberLocalTypes?.has(nodeType) && !isScopedEnumeratorName(name)) addDecl(name, "local");
        else extraBindings.push(buildBinding(name, "local"));
      }
    }

    let pushed = false;
    let pushedScopeCount = 0;
    let boundParameters: SyntaxNodeLike | null = null;
    const namespacePathStart = cppNamespacePath.length;
    const cppNamespaceName =
      bindingRules?.qualifiedFunctionNames && nodeType === "namespace_definition"
        ? node.childForFieldName("name")
        : null;
    const cppNamespaceIsInline = !!cppNamespaceName && /^\s*inline\s+namespace\b/u.test(sliceText(node, source));
    const createsCppNamespaceScope = !!cppNamespaceName && !cppNamespaceIsInline;
    const createsMemberScope = !!row.memberScopeTypes?.has(nodeType);
    if (createsCppNamespaceScope) {
      const name = cppNamespaceName;
      const segments = sliceText(name, source).replace(/\s+/gu, "").split("::").filter(Boolean);
      for (const segment of segments) {
        cppNamespacePath.push(segment);
        const key = cppNamespacePath.join("::");
        const map = cppNamespaceMaps.get(key) ?? new Map<string, Binding>();
        cppNamespaceMaps.set(key, map);
        cppNamespacePathByMap.set(map, key);
        const scope: Scope = {
          kind: "block",
          map,
          node,
          parent: stack[stack.length - 1],
        };
        stack.push(scope);
        allScopes.push(scope);
        if (!cppNamespaceScopes.has(key)) cppNamespaceScopes.set(key, scope);
        pushed = true;
        pushedScopeCount += 1;
      }
    } else if (support.createsFunctionScope(node)) {
      const scope: Scope = {
        kind: "function",
        map: new Map(),
        node,
        parent: qualifiedNamespaceScope ?? stack[stack.length - 1],
      };
      if (row.localScopeGateTypes?.has(nodeType)) scope.gate = "def";
      stack.push(scope);
      allScopes.push(scope);
      pushed = true;
      pushedScopeCount = 1;
      if (scopedFunctionName) {
        addDecl(scopedFunctionName.node, "function");
        const binding = scope.map.get(normalizeIdentifier(sliceText(scopedFunctionName.node, source)));
        if (binding) {
          const bindings = cppQualifiedMemberBindings.get(scopedFunctionName.qualifiedKey) ?? [];
          bindings.push(binding);
          cppQualifiedMemberBindings.set(scopedFunctionName.qualifiedKey, bindings);
        }
      }

      boundParameters = node.childForFieldName("parameters") ?? null;
      if (boundParameters) addPatternDecls(boundParameters, "param");
      attachPendingNames(scope);
    } else if (support.createsBlockScope(node) || createsMemberScope) {
      if (!row.moduleRootTypes?.has(nodeType)) {
        const scope: Scope = {
          kind: createsMemberScope ? "member" : "block",
          map: new Map(),
          node,
          parent: stack[stack.length - 1],
        };
        const written = innerImports.get(node.startIndex);
        if (written) for (const imp of written) bindImport(scope, imp);
        if (modules && nodeType === "declaration_list") {
          const name = node.parent?.childForFieldName("name");
          const declared = name && scope.parent?.map.get(normalizeIdentifier(sliceText(name, source)));
          if (declared) declared.module = scope;
          if (!written?.some(modules.opensParent)) scope.gate = "def";
        }
        attachPendingNames(scope);
        stack.push(scope);
        allScopes.push(scope);
        pushed = true;
        pushedScopeCount = 1;
        const blockParams = node.childForFieldName("parameters");
        if (blockParams && (blockParams.type === "block_parameters" || blockParams.type === "lambda_parameters")) {
          boundParameters = blockParams;
          addPatternDecls(blockParams, "param");
        }
        declareStatementPatterns(node, false);
      }
    } else if (row.localOnlyScopeTypes?.has(nodeType)) {
      // A Ruby class, module, or `class << self` body starts its own local scope.
      const scope: Scope = { kind: "block", map: new Map(), node, parent: stack[stack.length - 1] };
      if (row.localScopeGateTypes?.has(nodeType)) scope.gate = "body";
      stack.push(scope);
      allScopes.push(scope);
      pushed = true;
      pushedScopeCount = 1;
    } else if (
      row.typeScopeTypes?.has(nodeType) ||
      (!!parentType && bindingRules?.nestedTypeScopeParents?.[nodeType] === parentType)
    ) {
      // A generic type's parameters belong to its own declaration, not a sibling declaration.
      // Fields retain their existing scope through `addDeclSkippingTypeScope` below.
      const scope: Scope = {
        kind: "type",
        map: new Map(),
        node,
        parent: stack[stack.length - 1],
      };
      attachPendingNames(scope);
      stack.push(scope);
      allScopes.push(scope);
      pushed = true;
      pushedScopeCount = 1;
      bindHeaderParameters(node);
    }

    if (row.variableDeclarationTypes?.has(nodeType)) {
      addVariableDeclarations(node, addVariableDecl);
    }
    // A statement can declare in the scope that holds it without opening one (`using x = v`).
    if (nodeType === "expression_statement") declareStatementPatterns(node, false);

    if (row.declarationPatternTypes?.has(nodeType)) {
      const patternScope = stack[stack.length - 1];
      const allowed =
        !row.declarationPatternScopeTypes ||
        (!!patternScope && row.declarationPatternScopeTypes.has(patternScope.node.type));
      if (allowed) {
        const name = row.declarationPatternName?.(node) ?? node.childForFieldName("name");
        if (name) addDecl(name, "local");
      }
    }

    const templateValueParameter =
      parentType === "template_parameter_list" && row.templateValueParameterTypes?.has(nodeType);
    if (row.typeParameterTypes?.has(nodeType) || templateValueParameter) {
      // The inner parameter list of a C++ template-template parameter has its own scope.
      // The outer template's non-type parameters bind here, not in the enclosing file.
      const kind: BindingKind = templateValueParameter ? "param" : "type";
      for (const name of declaredNameNodes(node)) {
        // A scope that declares its parameters as it opens has already registered this name.
        if (preRegisteredNameSpans.has(nameSpanKey(name)) || !bindsName(name)) continue;
        addDecl(name, kind);
        preRegisteredNameSpans.add(nameSpanKey(name));
      }
    }

    const declarationName =
      isIdentifierNode && (registeredPatternNames?.has(node) || isDeclaredNameNode(support, row, node));
    if (
      declarationName &&
      scopeDeclarationNames(node) &&
      (!row.acceptLocalCapture || row.acceptLocalCapture(node)) &&
      !isScopedEnumeratorName(node) &&
      !preRegisteredNameSpans.has(nameSpanKey(node))
    ) {
      const kind = isParamNode(node) ? "param" : declarationKindToBindingKind(support.classifyDefinition(node));
      if (parentType && row.typeScopeParameterParents?.has(parentType)) addDecl(node, kind);
      else addDeclSkippingTypeScope(node, kind);
    }

    const nestedIdentifier = parentType !== undefined && idSet.has(parentType) && row.childSkipNameTypes?.has(nodeType);
    let lexicalBinding: Binding | undefined;
    if (isIdentifierNode && !declarationName && !nestedIdentifier) {
      const qualifiedName = bindingRules?.qualifiedFunctionNames ? qualifiedCppIdentifierForName(node) : null;
      if (qualifiedName) {
        const key = cppQualifiedNameSegments(qualifiedName, source).join("::");
        const occurrences = cppQualifiedMemberOccurrences.get(key) ?? [];
        const fallback = lookup(sliceText(node, source));
        occurrences.push({ node, range: toRange(node), ...(fallback ? { fallback } : {}) });
        cppQualifiedMemberOccurrences.set(key, occurrences);
      } else {
        const parent = node.parent;
        const memberProperty =
          parent && bindingRules?.nonLexicalMemberAccess && isMemberAccessNode(support, parent)
            ? getMemberAccessParts(support, parent).property
            : null;
        const isMemberProperty =
          !!memberProperty && memberProperty.startIndex <= node.startIndex && memberProperty.endIndex >= node.endIndex;
        // The suffix of a dotted extension owner is a member of its prefix; its spelling proves no binding.
        const isQualifiedSuffix = bindingRules?.nonLexicalUse?.(node) ?? false;
        if (!isMemberProperty && !isQualifiedSuffix) {
          const receiverPropertyUse = !!receiverProperty && isImplicitReceiverPropertyName(node);
          const name = sliceText(node, source);
          lexicalBinding = receiverPropertyUse ? lookupOutsideFunctions(name) : lookup(name, node);
          const path = modules?.pathBefore(node);
          if (modules && (path || !lexicalBinding)) {
            lateUses.push({ scope: stack[stack.length - 1] ?? rootScope, node, path });
          } else {
            const canonical = canonicalUseName(name, node);
            const deferred = deferToScope(canonical, lexicalBinding);
            const useId = node.id;
            if (deferred && useId !== undefined) queueUse(deferred, useId);
            else if (lexicalBinding) attachOccurrence(lexicalBinding, node);
          }
        }
      }
    }

    // A macro's tokens can name a binding without an occurrence that proves it (a `name =` label, a format string's
    // `{name}`): the binding keeps its occurrences, and they are incomplete.
    const unproven = nameReads?.unproven(node, nodeType, !!lexicalBinding);
    if (unproven) for (const binding of unproven) binding.occurrencesComplete = false;

    if (promotedBindings?.containerTypes.has(nodeType)) {
      const target = stack[stack.length - 1] ?? rootScope;
      for (const variable of promotedBindings.collect(node, source)) addBinding(target, variable, "local");
    }

    for (const child of node.namedChildren) {
      if (pushed) {
        const skipsBoundParameters =
          boundParameters &&
          boundParameters.startIndex === child.startIndex &&
          boundParameters.endIndex === child.endIndex;
        const skipsNameOrParameters =
          (row.functionNameTypes?.has(nodeType) || row.classNameTypes?.has(nodeType)) &&
          row.childSkipNameTypes?.has(child.type);
        const skipsCppNamespaceName = createsCppNamespaceScope && node.childForFieldName("name")?.id === child.id;
        if (skipsBoundParameters || skipsNameOrParameters || skipsCppNamespaceName) {
          continue;
        }
      }
      walk(child);
    }
    nameReadScope?.leave(node, nodeType);
    for (let index = 0; index < pushedScopeCount; index += 1) {
      const closed = stack[stack.length - 1];
      if (closed) closeScope(closed);
      stack.pop();
    }
    cppNamespacePath.length = namespacePathStart;
  };

  const prepareCppCallableBindings = (bindings: readonly Binding[]): boolean => {
    const bySignature = new Map<string, Binding[]>();
    for (const binding of bindings) {
      const callable = binding.callable;
      if (!callable?.signature || !callable.arity) {
        for (const candidate of bindings) candidate.occurrencesComplete = false;
        return false;
      }
      const entity = bySignature.get(callable.key) ?? [];
      entity.push(binding);
      bySignature.set(callable.key, entity);
    }
    for (const entity of bySignature.values()) {
      const occurrences = entity.flatMap((binding) => (binding.def ? [binding.def] : []));
      for (const binding of entity) {
        binding.occurrences = occurrences;
        delete binding.occurrencesComplete;
      }
    }
    return true;
  };
  const assignCppCallableOccurrence = (bindings: readonly Binding[], node: SyntaxNodeLike, range: Range): void => {
    const selected = cppSelectCallableBinding(bindings, node, source, file, file);
    if (selected) {
      selected.occurrences.push(range);
      return;
    }
    for (const binding of bindings) binding.occurrencesComplete = false;
  };
  const cppOccurrenceBindings = (binding: Binding): readonly Binding[] | null => {
    const collisions = binding.sameScopeFunctionBindings ?? [binding];
    if (collisions.length > 1 || binding.callable?.signature) return collisions;
    return null;
  };
  attachPendingNames(rootScope);
  walk(tree.rootNode);
  closeScope(rootScope);
  for (const { scope, imp, binding } of writtenImports) {
    const path = imp.from.split("::");
    if (!binding) path.pop();
    const returns = typeof imp.resolved === "string" && fileIdentityKey(imp.resolved) === fileIdentityKey(file);
    const module = modules?.moduleAt(scope, path, normalizeIdentifier, returns);
    if (!module) continue;
    if (!binding) {
      scope.starImports = scope.starImports!.filter((star) => star !== imp);
      for (const [name, target] of module.map) {
        if (scope.map.has(name) || !modules!.reaches(scope, module, target, tree.rootNode)) continue;
        scope.map.set(name, target);
        if (missedReads.has(name)) target.occurrencesComplete = false;
        stealCoveredOccurrences(scope, target, name);
      }
      continue;
    }
    const target = imp.kind === "named" ? module.map.get(normalizeIdentifier(imp.imported)) : undefined;
    if (imp.kind !== "named" || !target || target === binding) continue;
    // The import names the item, and so does each use of a name the import keeps.
    if (binding.occurrencesComplete === false) target.occurrencesComplete = false;
    if (imp.importedRange) target.occurrences.push(imp.importedRange);
    if (target.canonicalName === binding.canonicalName) target.occurrences.push(...binding.occurrences);
    const only = scope.map.get(binding.canonicalName) === binding && !binding.earlierSameScope;
    if (only) scope.map.set(binding.canonicalName, target);
  }
  for (const { scope, node, path } of lateUses) {
    // Whether a crate path returns to this file is proven when the occurrence is read.
    const module = path && modules?.moduleAt(scope, path, normalizeIdentifier, true);
    if (module === null) continue;
    const name = canonicalUseName(sliceText(node, source), node);
    const candidates = new Set([lookupCovering(module ?? scope, node, name, false)]);
    // An import can name this file, so a path that no scope places can still end at an item of its root.
    if (path && !module) candidates.add(lookupCovering(rootScope, node, name, false));
    for (const binding of candidates) if (binding) attachOccurrence(binding, node);
  }
  for (const collisions of cppFunctionCollisionGroups) prepareCppCallableBindings(collisions);
  const cppQualifiedCallableBindings = new Map<string, Binding[]>();
  for (const [key, memberBindings] of cppQualifiedMemberBindings) {
    const callableBindings = [
      ...new Set(memberBindings.flatMap((binding) => binding.sameScopeFunctionBindings ?? [binding])),
    ];
    if (prepareCppCallableBindings(callableBindings)) cppQualifiedCallableBindings.set(key, callableBindings);
  }
  for (const occurrence of cppFunctionOccurrences) {
    const group = cppOccurrenceBindings(occurrence.binding);
    if (group) {
      assignCppCallableOccurrence(group, occurrence.node, occurrence.range);
    } else {
      occurrence.binding.occurrences.push(occurrence.range);
    }
  }
  for (const [key, callableBindings] of cppQualifiedCallableBindings) {
    for (const occurrence of cppQualifiedMemberOccurrences.get(key) ?? []) {
      assignCppCallableOccurrence(callableBindings, occurrence.node, occurrence.range);
    }
  }
  for (const [key, occurrences] of cppQualifiedMemberOccurrences) {
    if (cppQualifiedCallableBindings.has(key)) continue;
    for (const occurrence of occurrences) {
      const fallback = occurrence.fallback;
      if (!fallback) continue;
      const group = cppOccurrenceBindings(fallback);
      if (group) {
        assignCppCallableOccurrence(group, occurrence.node, occurrence.range);
      } else {
        fallback.occurrences.push(occurrence.range);
      }
    }
  }

  const bindings = new Map<string, Binding[]>();
  const all: Binding[] = [];
  const flushedMaps = new Set<Map<string, Binding>>();
  const seenBindings = new Set<Binding>();
  const pushBinding = (binding: Binding): void => {
    if (seenBindings.has(binding)) return;
    seenBindings.add(binding);
    if (!bindings.has(binding.canonicalName)) bindings.set(binding.canonicalName, []);
    bindings.get(binding.canonicalName)!.push(binding);
    all.push(binding);
    if (binding.earlierSameScope) pushBinding(binding.earlierSameScope);
  };
  const flush = (scope: Scope) => {
    if (flushedMaps.has(scope.map)) return;
    flushedMaps.add(scope.map);
    for (const binding of scope.map.values()) pushBinding(binding);
  };
  for (const scope of allScopes) flush(scope);
  for (const binding of extraBindings) pushBinding(binding);
  return {
    bindings,
    all,
    allScopes,
    cppQualifiedFunctionBindings: cppQualifiedCallableBindings,
    hasGeneratedMembers: !!generatedMembers,
  };
}
