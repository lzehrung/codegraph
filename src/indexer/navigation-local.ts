import { scopesOfText } from "../engine/text.js";
import type { LanguageSupport } from "../languages.js";
import type { SyntaxNodeLike, SyntaxTreeLike } from "../languages/types.js";
import type { FileId } from "../types.js";
import { cppSelectCallableBinding } from "./cpp-callables.js";
import { cTagRole } from "../languages/definitions/c.js";
import {
  bindingCoversUse,
  laterLocalBlocksOuterUse,
  scopeAllowsUse,
  scopeIdentifierKey,
  scopeNodesFor,
  closestContainingScope,
  typeOnlyName,
  type ScopeNodeRow,
} from "./scope-nodes.js";
import { buildScopeIndexFromSource, type Binding, type ScopeIndex } from "./scope.js";
import { findClosestScopeBinding } from "./scope-lookup.js";
import { cachedParsedContextForIndexSync, cachedScopeIndexForIndex, retainScopeIndexForIndex } from "./parsed-cache.js";
import { SymbolKind, type ModuleIndex, type ProjectIndex, type SymbolDef } from "./types.js";

const FALLBACK_DECLARATION_TYPES = new Set([
  "function_declaration",
  "class_declaration",
  "variable_declarator",
  "interface_declaration",
  "type_alias_declaration",
  "function_definition",
  "class_definition",
  "assignment",
]);

const FALLBACK_CLASS_TYPES = new Set(["class_declaration", "class_definition"]);

/** Ordinary JavaScript functions rebind `this`; arrow functions and class methods do not. */
const DYNAMIC_THIS_FUNCTION_TYPES = new Set([
  "function_declaration",
  "function_expression",
  "function",
  "generator_function",
  "generator_function_declaration",
]);

/**
 * The declared name for a position on a declaration's own header (its keywords, name, or the
 * space between them), and the enclosing class name for a JavaScript/TypeScript `this` whose
 * value is lexically that class (not inside an ordinary nested function).
 *
 * A position inside the body or initializer is a use, not the declaration: `trim` in
 * `const handle = value?.trim()` must never resolve to `handle`.
 */
export function findDeclarationNameNode(
  sup: LanguageSupport,
  currentNode: SyntaxNodeLike | null,
): SyntaxNodeLike | null {
  if (!currentNode) return null;
  // `in` and `out` modify a type parameter: they name nothing, not even the declaration that holds them.
  if (currentNode.type === "variance" || currentNode.parent?.type === "variance") return null;
  const isThis = currentNode.type === "this";
  let current: SyntaxNodeLike | null = currentNode;
  while (current) {
    if (isThis && current !== currentNode && DYNAMIC_THIS_FUNCTION_TYPES.has(current.type)) return null;
    if (FALLBACK_DECLARATION_TYPES.has(current.type)) {
      let named = current.childForFieldName("name");
      if (!named && current.type === "assignment") {
        const left = current.child(0);
        if (left && sup.nodeTypes.identifier.includes(left.type)) {
          named = left;
        }
      }
      const tail =
        current.childForFieldName("body") ??
        current.childForFieldName("value") ??
        (current.type === "assignment" ? current.childForFieldName("right") : null);
      const headerEnd = tail ? tail.startIndex : current.endIndex;
      const onHeader = currentNode === current || currentNode.endIndex <= headerEnd;
      const ownClass = isThis && FALLBACK_CLASS_TYPES.has(current.type);
      if (named && sup.nodeTypes.identifier.includes(named.type) && (onHeader || ownClass)) {
        return named;
      }
    }
    current = current.parent;
  }
  return null;
}

export function getOrBuildScopeIndex(
  index: ProjectIndex,
  file: FileId,
  source: string,
  sup: LanguageSupport,
  mod: ModuleIndex,
  tree: SyntaxTreeLike,
): ScopeIndex {
  let scopeIndex = cachedScopeIndexForIndex(index, file);
  if (scopeIndex) return scopeIndex;
  const shared = cachedParsedContextForIndexSync(index, file);
  const parsed = shared ?? { source, sup, tree, nativeQueries: null };
  if (shared) {
    source = shared.source;
    sup = shared.sup;
    tree = shared.tree;
  }
  scopeIndex =
    scopesOfText(file, source, sup, mod.imports, tree) ??
    buildScopeIndexFromSource(file, source, sup, mod.imports, {
      tree,
      locals: mod.locals,
      parseErrorRanges: mod.parseErrorRanges,
    });
  retainScopeIndexForIndex(index, file, parsed, scopeIndex);
  return scopeIndex;
}

/** A later or not-yet-bound local can make an earlier outer-name read invalid. */
export function laterLocalShadowsUse(
  scopeIndex: ScopeIndex,
  bindingName: string,
  currentNode: SyntaxNodeLike,
  support: LanguageSupport,
  selectedRow?: ScopeNodeRow,
): boolean {
  const row = selectedRow ?? scopeNodesFor(support.id);
  if (typeOnlyName(row, currentNode)) return false;
  if (!row.laterLocalBlocksOuterKinds) return false;
  const canonicalName = scopeIdentifierKey(row, bindingName, currentNode, support.normalizeIdentifier);
  let scope = closestContainingScope(scopeIndex, currentNode);
  while (scope) {
    if (!scopeAllowsUse(row, scope, currentNode)) {
      scope = scope.parent;
      continue;
    }
    if (
      laterLocalBlocksOuterUse(
        row,
        scope,
        canonicalName,
        currentNode.startIndex,
        support.normalizeIdentifier,
        currentNode,
      )
    )
      return true;
    let binding = scope.map.get(canonicalName);
    while (binding && !bindingCoversUse(row, scope, binding, currentNode.startIndex, currentNode, support)) {
      binding = binding.earlierSameScope;
    }
    if (binding) return false;
    scope = scope.parent;
  }
  return false;
}

export function findClosestBinding(
  scopeIndex: ScopeIndex,
  file: FileId,
  bindingName: string,
  currentNode: SyntaxNodeLike,
  support: LanguageSupport,
  source?: string,
  tree?: SyntaxTreeLike,
): SymbolDef | null {
  const binding = findClosestScopeBinding(scopeIndex, bindingName, currentNode, support);
  return binding ? definitionForBinding(binding, file, currentNode, support, source, tree) : null;
}

/** The definition a scope binding names at a use, choosing C++ overloads by arity. */
export function definitionForBinding(
  binding: Binding,
  file: FileId,
  currentNode: SyntaxNodeLike,
  support: LanguageSupport,
  source?: string,
  tree?: SyntaxTreeLike,
  selectedRow?: ScopeNodeRow,
): SymbolDef | null {
  if (!binding.def) return null;
  const row = selectedRow ?? scopeNodesFor(support.id);
  const callableGrouping = row.bindingRules?.functionRedeclarations;
  if (callableGrouping === "overload-group" && binding.kind === "function" && source) {
    const collisions = binding.sameScopeFunctionBindings ?? [binding];
    if (collisions.length > 1 || binding.callable?.signature) {
      const selected = cppSelectCallableBinding(collisions, currentNode, source, file, file);
      if (!selected?.def) return null;
      return {
        file,
        localName: selected.name,
        kind: SymbolKind.Function,
        range: selected.def,
        ...(selected.callable ? { callable: selected.callable } : {}),
      };
    }
  }
  let kind = SymbolKind.Variable;
  if (binding.kind === "function") {
    kind = SymbolKind.Function;
  } else if (binding.kind === "class") {
    kind = SymbolKind.Class;
  } else if (binding.kind === "type") {
    kind = SymbolKind.TypeAlias;
  }
  const range = binding.def;
  const tagRole = row.bindingRules?.usesTagNamespace && binding.node ? cTagRole(binding.node) : undefined;
  return {
    file,
    localName: binding.name,
    kind,
    range,
    ...(binding.callable ? { callable: binding.callable } : {}),
    ...(tagRole ? { cTag: tagRole } : {}),
  };
}
