import { sliceText, toRange } from "../util/ast.js";
import { getNativeSyntaxTreeExecution } from "../native/tree-sitter-native.js";
import { ProjectedSyntaxTree } from "../native/projected-tree.js";
import { declarationKindToBindingKind } from "./declarations.js";
import { callableIdentityForDeclaration, callableIdentityForGeneratedMember } from "./callable-identity.js";
import { callableIdentityPolicyFor } from "./callable-identity-policies/index.js";
import { nearestMemberContainer } from "../graphs/symbol-graph-detailed/receiver-calls.js";
import { phpConstructorPromotedVariable } from "./navigation-php.js";
import type { LanguageSupport } from "../languages.js";
import { generatedMembersIn } from "../languages/generated-members.js";
import {
  bindingCoversUse,
  bindingHiddenFromUse,
  isDeclaredNameNode,
  isExplicitMethodCall,
  rejectsLexicalBindingAtSelector,
  scopeAllowsUse,
  scopeIdentifierKey,
  scopeIsEmptyBody,
  scopeIsLocalGate,
  scopeNodesFor,
} from "./scope-nodes.js";
import type { GeneratedMember, SyntaxNodeLike, SyntaxTreeLike } from "../languages/types.js";
import type { Range } from "../types.js";
import { SymbolKind, type ImportBinding, type ParseErrorRange, type SymbolDef } from "./types.js";
import type { Binding, BindingKind, Scope, ScopeIndex } from "./scope-types.js";

export type { Binding, BindingKind, Scope, ScopeIndex };

/** A closer lexical binding hides a file alias. */
export function fileBindingIsUnshadowed(scopeIndex: ScopeIndex, binding: Binding | null): boolean {
  return !binding || (!!binding.import && scopeIndex.allScopes[0]?.map.get(binding.canonicalName) === binding);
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
  const extraBindings: Binding[] = [];
  const extraBindingSpans = new Set<string>();
  const bindingSpanKey = (binding: Binding): string => {
    const start = binding.def?.start.index;
    const end = binding.def?.end.index;
    return `${binding.canonicalName}:${start ?? ""}:${end ?? ""}`;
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
  const addImportBinding = (target: Scope, name: string, kind: BindingKind, importBinding: ImportBinding): void => {
    const binding: Binding = {
      name,
      canonicalName: normalizeIdentifier(name),
      kind,
      occurrences: [],
      import: importBinding,
    };
    target.map.set(binding.canonicalName, binding);
  };
  const bindImport = (target: Scope, imp: ImportBinding): void => {
    if (imp.kind === "default") addImportBinding(target, imp.local, "importDefault", imp);
    else if (imp.kind === "named") addImportBinding(target, imp.local, "importNamed", imp);
    else if (imp.kind === "namespace") addImportBinding(target, imp.localNS, "namespace", imp);
  };
  for (const imp of imports) bindImport(rootScope, imp);

  const { referenceNeedsVerification } = row;
  const generatedMembers = generatedMembersIn(support, source);
  const canDeferForward = !!row.wholeScopeKinds?.size || !!row.wholeScopeDeclarationTypes?.size;
  const nodeById = (id: number): SyntaxNodeLike | undefined =>
    tree instanceof ProjectedSyntaxTree ? tree.nodeById(id) : undefined;
  const idSet = new Set([...support.nodeTypes.identifier, ...(support.nodeTypes.shorthandPropertyIdentifier ?? [])]);
  const scopeDeclarationNames = support.scopeDeclarationNames;
  const isTypeOnlyUse = row.typeOnlyName ?? (() => false);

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
    if (!types) return false;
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
    const key = binding.canonicalName;
    const existing = target.map.get(key);
    const sameSpan =
      !!existing?.def &&
      !!binding.def &&
      existing.def.start.index === binding.def.start.index &&
      existing.def.end.index === binding.def.end.index;
    // Pattern walks can register one name node twice. A second pass with a different kind is the
    // real classification and replaces it.
    if (sameSpan && existing?.kind === kind) return;
    if (!sameSpan && existing && !extraBindingSpans.has(bindingSpanKey(existing))) {
      binding.earlierSameScope = existing;
    }
    target.map.set(key, binding);
    stealCoveredOccurrences(target, binding, key);
  };

  /**
   * The scope a declaration that is not a local variable binds in. The body of a Ruby class or module holds only its
   * own locals, so its methods, classes, and constants bind in the scope outside it, as they did before the body had a
   * scope of its own.
   */
  const nonLocalDeclarationScope = (): Scope | undefined => {
    const localOnly = row.localOnlyScopeTypes;
    if (!localOnly) return stack[stack.length - 1];
    for (let index = stack.length - 1; index >= 0; index -= 1) {
      const scope = stack[index]!;
      if (localOnly?.has(scope.node.type)) continue;
      return scope;
    }
    return rootScope;
  };

  const addDecl = (nameNode: SyntaxNodeLike, kind: BindingKind, generated?: GeneratedMember): void => {
    const target = nonLocalDeclarationScope();
    if (target) addBinding(target, nameNode, kind, generated);
  };

  const addVariableDecl = (nameNode: SyntaxNodeLike, kind: BindingKind): void => {
    addBinding(stack[stack.length - 1] ?? rootScope, nameNode, kind);
  };

  const lookup = (name: string, node?: SyntaxNodeLike, accept?: (binding: Binding) => boolean): Binding | undefined => {
    const canonicalName = node ? scopeIdentifierKey(row, name, node, normalizeIdentifier) : normalizeIdentifier(name);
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
        const hidden = bindingHiddenFromUse(row, hit, node, methodCall, typeOnly, crossedGate, normalizeIdentifier);
        if (!hidden && (!accept || accept(hit))) break;
        hit = hit.earlierSameScope;
      }
      if (hit) return hit;
      if (scopeIsLocalGate(scope)) crossedGate = true;
    }
    let root = rootScope.map.get(canonicalName);
    while (root) {
      const hidden = bindingHiddenFromUse(row, root, node, methodCall, typeOnly, crossedGate, normalizeIdentifier);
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
    for (const child of pattern.namedChildren) {
      if (defaultNode && child.id === defaultNode.id) continue;
      addPatternDecls(child, kind, addBindingToScope);
    }
    if (defaultNode && kind === "param") walk(defaultNode);
  };

  const addVariableDeclarations = (
    node: SyntaxNodeLike,
    addBindingToScope: (nameNode: SyntaxNodeLike, kind: BindingKind) => void = addDecl,
  ): void => {
    for (const child of node.namedChildren) {
      if (row.variableDeclaratorTypes?.has(child.type)) {
        const name = child.childForFieldName("name");
        if (name) addPatternDecls(name, "local", addBindingToScope);
      } else if (row.assignmentIdentifierTypes?.has(child.type) && row.assignmentDeclarationTypes?.has(node.type)) {
        const left = node.childForFieldName("left");
        // `y = x` names both identifiers. Only the left-hand side declares; the right-hand side
        // is a use and must not become a same-scope binding that hides the real declaration.
        if (left && (left.startIndex !== child.startIndex || left.endIndex !== child.endIndex)) continue;
        if (!row.acceptLocalCapture || row.acceptLocalCapture(child)) addBindingToScope(child, "local");
      }
    }
  };

  const isMemberFunction = (node: SyntaxNodeLike): boolean => {
    if (row.memberFunctionTypes?.has(node.type)) {
      return true;
    }
    const containers = row.memberContainerTypes;
    if (!containers) return false;
    for (let current = node.parent; current; current = current.parent) {
      if (containers.has(current.type)) return true;
    }
    return false;
  };

  const canonicalUseName = (name: string, node: SyntaxNodeLike): string => {
    const normalized = scopeIdentifierKey(row, name, node, normalizeIdentifier);
    if (receiverProperty && isImplicitReceiverPropertyName(node)) return `${variablePrefix}${normalized}`;
    return normalized;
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

  const deferToScope = (binding: Binding | undefined): Scope | undefined => {
    if (!binding && canDeferForward) {
      for (let index = stack.length - 1; index >= 0; index -= 1) {
        const scope = stack[index]!;
        if (scopeCanGainCoveringBinding(scope)) return scope;
      }
    }
    return undefined;
  };

  const scopeCanGainCoveringBinding = (scope: Scope): boolean =>
    !!row.wholeScopeKinds?.has(scope.kind) || !!row.wholeScopeDeclarationTypes?.size;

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
            !bindingCoversUse(row, scope, binding, useStart, useNode, support))
        ) {
          binding = binding.earlierSameScope;
        }
        if (binding) return binding;
      }
      if (scopeIsLocalGate(scope)) crossedGate = true;
      scope = scope.parent;
    }
    return undefined;
  };

  const attachOccurrence = (binding: Binding, useNode: SyntaxNodeLike): void => {
    if (rejectsLexicalBindingAtSelector(row, binding, useNode)) return;
    if (row.nonLexicalUse?.(useNode)) return;
    if (referenceNeedsVerification?.(useNode, normalizeIdentifier)) {
      binding.occurrencesComplete = false;
      return;
    }
    const range = toRange(useNode);
    binding.occurrences.push(range);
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

  const nameReads = row.unprovenNameReads?.(lookup);

  const walk = (node: SyntaxNodeLike) => {
    if (node.startIndex === node.endIndex) return;
    const nodeType = node.type;
    const nameReadScope = nameReads?.scopeTypes[nodeType] ? nameReads : undefined;
    nameReadScope?.enter(node, nodeType);
    const parentType = node.parent?.type;
    const isIdentifierNode = idSet.has(nodeType);
    // A name-registering node puts its name in the *current* (enclosing) scope before the push
    // below creates the node's own scope. C# local functions need that: they are callable from
    // sibling statements in the enclosing method, unlike a JS named function expression's
    // self-only visibility, which the language's `scopeDeclarationNames` hook handles instead.
    if (row.functionNameTypes?.has(nodeType)) {
      const name = node.childForFieldName("name");
      if (name && bindsName(name) && (support.membersAreImplicitlyInScope || !isMemberFunction(node))) {
        // The child walk meets the name again and must not bind it twice.
        preRegisteredNameSpans.add(nameSpanKey(name));
        addDecl(name, "function");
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
      if (name && bindsName(name)) addDecl(name, "type");
    }
    if (row.enumMemberTypes?.has(nodeType)) {
      const name = node.childForFieldName("name");
      if (name) {
        extraBindings.push(buildBinding(name, "local"));
      }
    }

    let pushed = false;
    let pushedScopeCount = 0;
    let boundParameters: SyntaxNodeLike | null = null;
    if (support.createsFunctionScope(node)) {
      const scope: Scope = {
        kind: "function",
        map: new Map(),
        node,
        parent: stack[stack.length - 1],
      };
      if (row.localScopeGateTypes?.has(nodeType)) scope.gate = "def";
      stack.push(scope);
      allScopes.push(scope);
      pushed = true;
      pushedScopeCount = 1;

      boundParameters = node.childForFieldName("parameters") ?? null;
      if (boundParameters) addPatternDecls(boundParameters, "param");
    } else if (support.createsBlockScope(node)) {
      if (!row.moduleRootTypes?.has(nodeType)) {
        const scope: Scope = {
          kind: "block",
          map: new Map(),
          node,
          parent: stack[stack.length - 1],
        };
        stack.push(scope);
        allScopes.push(scope);
        pushed = true;
        pushedScopeCount = 1;
        const blockParams = node.childForFieldName("parameters");
        if (blockParams && (blockParams.type === "block_parameters" || blockParams.type === "lambda_parameters")) {
          boundParameters = blockParams;
          addPatternDecls(blockParams, "param");
        }
      }
    } else if (row.localOnlyScopeTypes?.has(nodeType)) {
      // A Ruby class, module, or `class << self` body starts its own local scope.
      const scope: Scope = { kind: "block", map: new Map(), node, parent: stack[stack.length - 1] };
      if (row.localScopeGateTypes?.has(nodeType)) scope.gate = "body";
      stack.push(scope);
      allScopes.push(scope);
      pushed = true;
      pushedScopeCount = 1;
    }

    if (row.variableDeclarationTypes?.has(nodeType)) {
      addVariableDeclarations(node, addVariableDecl);
    }

    const declarationName = isIdentifierNode && isDeclaredNameNode(support, node);
    if (
      declarationName &&
      scopeDeclarationNames(node) &&
      (!row.acceptLocalCapture || row.acceptLocalCapture(node)) &&
      !preRegisteredNameSpans.has(nameSpanKey(node))
    ) {
      const kind = isParamNode(node) ? "param" : declarationKindToBindingKind(support.classifyDefinition(node));
      addDecl(node, kind);
    }

    const nestedIdentifier = parentType !== undefined && idSet.has(parentType) && row.childSkipNameTypes?.has(nodeType);
    let lexicalBinding: Binding | undefined;
    if (isIdentifierNode && !declarationName && !nestedIdentifier) {
      // The suffix of a dotted extension owner is a member of its prefix; its spelling proves no binding.
      const isQualifiedSuffix = bindingRules?.nonLexicalUse?.(node) ?? false;
      if (!isQualifiedSuffix) {
        const receiverPropertyUse = !!receiverProperty && isImplicitReceiverPropertyName(node);
        const name = sliceText(node, source);
        lexicalBinding = receiverPropertyUse ? lookupOutsideFunctions(name) : lookup(name, node);
        const deferred = deferToScope(lexicalBinding);
        const useId = node.id;
        if (deferred && useId !== undefined) queueUse(deferred, useId);
        else if (lexicalBinding) attachOccurrence(lexicalBinding, node);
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
        if (skipsBoundParameters || skipsNameOrParameters) {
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
  };

  walk(tree.rootNode);
  closeScope(rootScope);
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
    cppQualifiedFunctionBindings: new Map(),
    hasGeneratedMembers: !!generatedMembers,
  };
}
