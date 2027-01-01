import { supportForFileWithoutHeaderSample } from "../../languages.js";
import type { SyntaxNodeLike, SyntaxTreeLike } from "../../languages/types.js";
import { getNativeSyntaxTreeExecution } from "../../native/tree-sitter-native.js";
import { ProjectedSyntaxTree } from "../../native/projected-tree.js";
import type { Range } from "../../types.js";
import { sliceText } from "../../util/ast.js";
import { normalizeCsharpQualifiedName } from "../../util/identifiers.js";
import { csharpGenericArity, csharpTypeNameWithArity } from "../../util/csharp-tree.js";
import { fileIdentityKey } from "../../util/paths.js";
import type { ParsedFileContext } from "../parse-context.js";
import {
  cachedParsedContextForIndexSync,
  readQuerySourceForIndexSync,
  retainParsedContextForIndexSync,
} from "../parsed-cache.js";
import { type ProjectIndex, type SymbolDef } from "../types.js";
import { definitionIdentityKey } from "../reference-context.js";
import { toTreeSitterPosition } from "../shared.js";
import type { SharedOwnerIdentity } from "./owner-identity-types.js";
export const CSHARP_PARTIAL_CONTAINER_TYPES = new Set([
  "class_declaration",
  "struct_declaration",
  "record_declaration",
  "interface_declaration",
]);

function csharpModifierHas(node: SyntaxNodeLike, source: string, keyword: string): boolean {
  const text = sliceText(node, source).trim();
  return text === keyword || text.split(/\s+/).includes(keyword);
}

/** True when the declaration's own modifier list (not its body or bases) contains `keyword`. */
function csharpContainerHasModifier(container: SyntaxNodeLike, source: string, keyword: string): boolean {
  const body = container.childForFieldName("body");
  for (const child of container.namedChildren ?? []) {
    if (body && child.id === body.id) continue;
    if (child.type === "declaration_list" || child.type === "class_body" || child.type === "base_list") {
      continue;
    }
    if (child.type === "modifier" && csharpModifierHas(child, source, keyword)) return true;
    if (child.type === "modifiers") {
      for (const nested of child.namedChildren ?? []) {
        if (nested.type === "modifier" && csharpModifierHas(nested, source, keyword)) return true;
      }
    }
  }
  return false;
}

function isCSharpPartialContainer(container: SyntaxNodeLike, source: string): boolean {
  return CSHARP_PARTIAL_CONTAINER_TYPES.has(container.type) && csharpContainerHasModifier(container, source, "partial");
}

/** A `file` modifier on the type or any enclosing type makes the owner file-local. */
function csharpOwnerIsFileLocal(container: SyntaxNodeLike, source: string): boolean {
  for (let current: SyntaxNodeLike | null = container; current; current = current.parent) {
    if (CSHARP_PARTIAL_CONTAINER_TYPES.has(current.type) && csharpContainerHasModifier(current, source, "file")) {
      return true;
    }
  }
  return false;
}

/** Declared C# name with verbatim `@` and formatting characters removed, per identifier equality. */
function csharpNameText(node: SyntaxNodeLike | null, source: string): string {
  if (!node) return "";
  return normalizeCsharpQualifiedName(sliceText(node, source));
}

const CSHARP_CONDITIONAL_WRAPPERS: Record<string, true> = { preproc_if: true, preproc_elif: true, preproc_else: true };

/**
 * The file-scoped `namespace N;` that governs `container`, or `""`. It is a sibling that precedes the
 * declarations it governs, not their ancestor, so a walk up the tree never meets it.
 */
function csharpFileScopedNamespace(container: SyntaxNodeLike, source: string): string {
  let root: SyntaxNodeLike = container;
  while (root.parent) root = root.parent;
  const find = (nodes: readonly SyntaxNodeLike[]): string => {
    for (const node of nodes) {
      if (node.startIndex >= container.startIndex) break;
      if (node.type === "file_scoped_namespace_declaration") {
        const nsNode =
          node.childForFieldName("name") ??
          node.namedChildren.find((child) => child.type === "identifier" || child.type === "qualified_name");
        return csharpNameText(nsNode ?? null, source);
      }
      const wrapped = CSHARP_CONDITIONAL_WRAPPERS[node.type] ? find(node.namedChildren) : "";
      if (wrapped) return wrapped;
    }
    return "";
  };
  return find(root.namedChildren);
}
/**
 * Namespace + enclosing type names (each carrying its generic arity) + the
 * type name. The container's own arity is stored on
 * {@link SharedOwnerIdentity} instead of encoding it into this path.
 */
function getCSharpFullPath(container: SyntaxNodeLike, source: string): string | null {
  const nameNode = container.childForFieldName("name");
  const typeName = csharpNameText(nameNode, source);
  if (!typeName) return null;
  const outer: string[] = [];
  const namespaces: string[] = [];
  let current = container.parent;
  while (current) {
    if (CSHARP_PARTIAL_CONTAINER_TYPES.has(current.type)) {
      const outerName = csharpNameText(current.childForFieldName("name"), source);
      if (outerName) outer.push(csharpTypeNameWithArity(outerName, csharpGenericArity(current)));
    }
    if (current.type === "namespace_declaration" || current.type === "file_scoped_namespace_declaration") {
      const nsNode =
        current.childForFieldName("name") ??
        (current.namedChildren ?? []).find((child) => child.type === "identifier" || child.type === "qualified_name");
      const nsText = csharpNameText(nsNode ?? null, source);
      if (nsText) namespaces.push(nsText);
    }
    current = current.parent;
  }
  outer.reverse();
  namespaces.reverse();
  const fileScoped = csharpFileScopedNamespace(container, source);
  const parts = [...(fileScoped ? [fileScoped] : []), ...namespaces, ...outer, typeName];
  return parts.join(".");
}
function sharedOwnerIdentityKey(identity: SharedOwnerIdentity): string {
  return `${identity.languageId}\0${identity.fullPath}\0${identity.declarationKind ?? ""}\0${identity.genericArity ?? 0}\0${identity.fileLocalTo ?? ""}`;
}
function parsedContextForIdentity(index: ProjectIndex, file: string): ParsedFileContext | null {
  const retained = cachedParsedContextForIndexSync(index, file);
  if (retained) return retained;

  const source = readQuerySourceForIndexSync(index, file);
  const sup = supportForFileWithoutHeaderSample(file, index.languageExtensions);
  if (source === null || !sup || sup.id !== "csharp") return null;
  const execution = getNativeSyntaxTreeExecution(source, sup);
  if (!execution.tree) return null;
  const context: ParsedFileContext = {
    source,
    tree: new ProjectedSyntaxTree(source, execution.tree),
    sup,
    nativeQueries: null,
  };
  retainParsedContextForIndexSync(index, file, context);
  return context;
}

function csharpContainerAtRange(tree: SyntaxTreeLike, range: Range): SyntaxNodeLike | null {
  const root = tree.rootNode;
  const startIndex = range.start.index;
  const node =
    typeof startIndex === "number"
      ? root.descendantForIndex(startIndex, range.end.index ?? startIndex)
      : root.descendantForPosition(toTreeSitterPosition(range.start), toTreeSitterPosition(range.start));
  let current: SyntaxNodeLike | null = node;
  while (current) {
    if (CSHARP_PARTIAL_CONTAINER_TYPES.has(current.type)) return current;
    current = current.parent;
  }
  return null;
}

const partialExportIdentities = new WeakMap<ProjectIndex, Map<string, SharedOwnerIdentity | null>>();

function csharpPartialExportIdentity(index: ProjectIndex, def: SymbolDef): SharedOwnerIdentity | null {
  const cacheKey = definitionIdentityKey(def);
  let cache = partialExportIdentities.get(index);
  if (!cache) {
    cache = new Map();
    partialExportIdentities.set(index, cache);
  }
  if (cache.has(cacheKey)) return cache.get(cacheKey) ?? null;

  const languageId = supportForFileWithoutHeaderSample(def.file, index.languageExtensions)?.id;
  if (languageId !== "csharp") {
    cache.set(cacheKey, null);
    return null;
  }
  const context = parsedContextForIdentity(index, def.file);
  if (!context) {
    cache.set(cacheKey, null);
    return null;
  }
  const container = csharpContainerAtRange(context.tree, def.range);
  const identity = container ? csharpOwnerIdentity(container, context.source, def.file) : null;
  cache.set(cacheKey, identity);
  return identity;
}

function compareSymbolDefsDeterministic(left: SymbolDef, right: SymbolDef): number {
  const leftFile = fileIdentityKey(left.file);
  const rightFile = fileIdentityKey(right.file);
  if (leftFile !== rightFile) return leftFile < rightFile ? -1 : 1;
  const leftIndex = left.range.start.index;
  const rightIndex = right.range.start.index;
  if (typeof leftIndex === "number" && typeof rightIndex === "number" && leftIndex !== rightIndex) {
    return leftIndex - rightIndex;
  }
  if (left.range.start.line !== right.range.start.line) return left.range.start.line - right.range.start.line;
  return left.range.start.column - right.range.start.column;
}

/** Deterministic representative among proven-equivalent C# partial type parts. */
export function selectCsharpPartialRepresentative(group: readonly SymbolDef[]): SymbolDef {
  let best = group[0]!;
  for (let i = 1; i < group.length; i += 1) {
    const candidate = group[i]!;
    if (compareSymbolDefsDeterministic(candidate, best) < 0) best = candidate;
  }
  return best;
}

/**
 * Collapse proven-equivalent C# `partial` type declarations to one representative
 * before implicit-unit uniqueness is judged. Non-partial same-name types, other
 * kinds, other generic arities, and other enclosing owners stay distinct.
 * Lookup stays on the candidate list already collected from compilation-unit peers.
 */
export function coalesceEquivalentCsharpPartialExports(
  index: ProjectIndex,
  matches: readonly SymbolDef[],
): SymbolDef[] {
  if (matches.length <= 1) return [...matches];

  const grouped = new Map<string, SymbolDef[]>();
  const unmatched: SymbolDef[] = [];
  for (const match of matches) {
    const identity = csharpPartialExportIdentity(index, match);
    if (!identity) {
      unmatched.push(match);
      continue;
    }
    const key = sharedOwnerIdentityKey(identity);
    const group = grouped.get(key);
    if (group) group.push(match);
    else grouped.set(key, [match]);
  }

  const coalesced = [...unmatched];
  for (const group of grouped.values()) {
    coalesced.push(selectCsharpPartialRepresentative(group));
  }
  return coalesced;
}

/** Partial C# parts share only their exact namespace, enclosing owner, kind, arity, and file scope. */
export function csharpOwnerIdentity(
  container: SyntaxNodeLike,
  source: string,
  file: string,
): SharedOwnerIdentity | null {
  if (!isCSharpPartialContainer(container, source)) return null;
  const fullPath = getCSharpFullPath(container, source);
  if (!fullPath) return null;
  return {
    languageId: "csharp",
    fullPath,
    declarationKind: container.type,
    genericArity: csharpGenericArity(container),
    ...(csharpOwnerIsFileLocal(container, source) ? { fileLocalTo: fileIdentityKey(file) } : {}),
  };
}
