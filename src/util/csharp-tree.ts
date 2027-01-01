import type { SyntaxNodeLike, SyntaxTreeLike } from "../languages/types.js";

const CSHARP_NAME_NODE_TYPES: Record<string, true> = {
  identifier: true,
  qualified_name: true,
  alias_qualified_name: true,
  predefined_type: true,
};

const CSHARP_IMPORT_DIRECTIVE_TYPES: Record<string, true> = {
  using_directive: true,
  extern_alias_directive: true,
};

const CSHARP_PREPROCESSOR_WRAPPER_TYPES: Record<string, true> = {
  preproc_if: true,
  preproc_elif: true,
  preproc_else: true,
};
/**
 * Nodes a using directive can sit under: the compilation unit, namespace bodies, and conditional-compilation
 * wrappers. `ERROR` is a recovery node that keeps the directives the grammar could not place in a namespace.
 * Type declarations are absent, so a walk never enters a type body.
 */
const CSHARP_DIRECTIVE_CONTAINER_TYPES: Record<string, true> = {
  compilation_unit: true,
  namespace_declaration: true,
  declaration_list: true,
  ERROR: true,
  ...CSHARP_PREPROCESSOR_WRAPPER_TYPES,
};

/** Marks a declared type name only its own file can see (a C# 11 `file` type); other files' lookups skip it. */
export const CSHARP_FILE_LOCAL_PREFIX = "file ";

/** Generic arity declared by a type, from its own parameter list. */
export function csharpGenericArity(container: SyntaxNodeLike): number {
  const parameters =
    container.childForFieldName("type_parameters") ??
    container.namedChildren.find((child) => child.type === "type_parameter_list");
  if (!parameters) return 0;
  let arity = 0;
  for (const child of parameters.namedChildren) {
    if (child.type === "type_parameter" || child.type === "identifier") arity += 1;
  }
  return arity;
}

/** Type arguments belong to the generic name, not to an identifier used inside its argument list. */
export function csharpTypeArgumentArity(node: SyntaxNodeLike): number {
  while (node.type === "qualified_name" || node.type === "alias_qualified_name") {
    const name = node.childForFieldName("name");
    if (!name) return 0;
    node = name;
  }
  const generic = node.type === "generic_name" ? node : node.parent;
  if (generic?.type !== "generic_name") return 0;
  const name = generic.childForFieldName("name") ?? generic.namedChildren[0];
  if (node !== generic && name?.id !== node.id) return 0;
  const argumentsNode = generic.namedChildren.find((child) => child.type === "type_argument_list");
  if (!argumentsNode) return 0;
  let arity = 1;
  for (let index = 0; ; index += 1) {
    const child = argumentsNode.child(index);
    if (!child) break;
    if (child.type === ",") arity += 1;
  }
  return arity;
}

/** Compiler-style arity suffix; a backtick cannot collide with a C# identifier. */
export function csharpTypeNameWithArity(name: string, arity: number): string {
  return arity ? `${name}\`${arity}` : name;
}

export type CsharpNamePath = {
  value: string;
  leaf: SyntaxNodeLike;
};

export type CsharpUsingDirective = CsharpNamePath & {
  rawValue: string;
  alias?: SyntaxNodeLike;
  isStatic: boolean;
  isGlobal: boolean;
};

/**
 * A C# namespace declaration and the source span it governs. A block-scoped namespace spans from its
 * `namespace` keyword to its closing `}`; a file-scoped one spans to the end of the file. Nested block
 * scopes compose their names (`Outer` and `Outer.Inner`), so the innermost region containing a declaration
 * is its namespace. The global namespace (`""`) spans the whole file when the file declares a type outside
 * every namespace and also opens a namespace.
 */
export type CsharpNamespaceRegion = {
  name: string;
  start: number;
  end: number;
};

/**
 * What one C# file declares, read from its own syntax tree and stored with its module. Nothing here depends
 * on another file, so a cached module stays valid while its source does; lookups that need other files'
 * declarations combine these facts across the index when they run.
 */
export type CsharpNamespaceFacts = {
  /** Namespace regions in source order, each opened by this file. */
  regions: CsharpNamespaceRegion[];
  /**
   * Types declared directly in a namespace or in the global namespace, as dotted names (`Outer.Inner.Type`, or
   * `Type` for a global one). Generic names carry a compiler-style backtick and arity suffix, so a bare name `X`
   * never binds `X<T>`. A C# 11 `file` type carries {@link CSHARP_FILE_LOCAL_PREFIX}, visible only in its own file.
   */
  types: string[];
};

/** Builds a supported C# name path from native syntax nodes. */
export function csharpNamePath(node: SyntaxNodeLike | null): CsharpNamePath | null {
  if (!node) return null;
  if (
    node.type === "array_type" ||
    node.type === "nullable_type" ||
    node.type === "pointer_type" ||
    node.type === "ref_type" ||
    node.type === "generic_name"
  ) {
    return null;
  }
  if (node.type === "identifier" || node.type === "predefined_type") {
    return { value: node.text, leaf: node };
  }
  if (node.type === "qualified_name") {
    const qualifierNode = node.childForFieldName("qualifier");
    const qualifier = csharpNamePath(qualifierNode);
    const name = csharpNamePath(node.childForFieldName("name"));
    if (!name || (qualifierNode && !qualifier)) return null;
    const value = qualifier ? qualifier.value + "." + name.value : name.value;
    return { value, leaf: name.leaf };
  }
  if (node.type === "alias_qualified_name") {
    const alias = csharpNamePath(node.childForFieldName("alias"));
    const name = csharpNamePath(node.childForFieldName("name"));
    if (!alias || !name) return null;
    return { value: alias.value + "::" + name.value, leaf: name.leaf };
  }
  const wrappedName = node.namedChildren.find((child) => CSHARP_NAME_NODE_TYPES[child.type]);
  return csharpNamePath(wrappedName ?? null);
}

/**
 * Returns C# using/extern-alias directives in source order from the projected native tree. Only the
 * compilation unit, namespace bodies, and conditional-compilation wrappers can hold one, so the walk never
 * enters a type.
 */
export function collectCsharpImportDirectives(tree: SyntaxTreeLike): SyntaxNodeLike[] {
  const directives: SyntaxNodeLike[] = [];
  const stack: SyntaxNodeLike[] = [tree.rootNode];
  while (stack.length) {
    const node = stack.pop();
    if (!node) continue;
    if (CSHARP_IMPORT_DIRECTIVE_TYPES[node.type]) {
      directives.push(node);
      continue;
    }
    if (!CSHARP_DIRECTIVE_CONTAINER_TYPES[node.type]) continue;
    const children = node.namedChildren;
    for (let index = children.length - 1; index >= 0; index -= 1) {
      const child = children[index];
      if (child) stack.push(child);
    }
  }
  return directives;
}

export function csharpUsingDirective(node: SyntaxNodeLike): CsharpUsingDirective | null {
  if (node.type !== "using_directive") return null;
  const alias = node.childForFieldName("name") ?? undefined;
  const target = node.namedChildren.find((child) => child !== alias && child.type !== "comment");
  if (!target) return null;
  const path = csharpNamePath(target);
  if (!path) return null;
  let isStatic = false;
  let isGlobal = false;
  for (let index = 0; ; index += 1) {
    const child = node.child(index);
    if (!child) break;
    if (child.type === "static") isStatic = true;
    if (child.type === "global") isGlobal = true;
  }
  return {
    ...path,
    rawValue: target.text,
    ...(alias ? { alias } : {}),
    isStatic,
    isGlobal,
  };
}
/**
 * The region enclosing `position` in a file's regions: the containing region that starts last, which is the innermost
 * of properly nested regions. `undefined` outside every region and without a position.
 */
export function csharpNamespaceRegionAtIndex(
  regions: readonly CsharpNamespaceRegion[],
  position: number | undefined,
): CsharpNamespaceRegion | undefined {
  if (position === undefined) return undefined;
  let innermost: CsharpNamespaceRegion | undefined;
  for (const region of regions) {
    if (position < region.start || position >= region.end) continue;
    if (!innermost || region.start >= innermost.start) innermost = region;
  }
  return innermost;
}

/** The namespace enclosing `position` in a file's regions (`""` for the global namespace, and without a position). */
export function csharpNamespaceAtIndex(
  regions: readonly CsharpNamespaceRegion[],
  position: number | undefined,
): string {
  return csharpNamespaceRegionAtIndex(regions, position)?.name ?? "";
}

function isCsharpNamespaceRegion(value: unknown): value is CsharpNamespaceRegion {
  if (!value || typeof value !== "object") return false;
  const region = value as { name?: unknown; start?: unknown; end?: unknown };
  const { name, start, end } = region;
  return (
    typeof name === "string" &&
    typeof start === "number" &&
    typeof end === "number" &&
    Number.isSafeInteger(start) &&
    Number.isSafeInteger(end) &&
    start >= 0 &&
    end >= start
  );
}

/** Whether a persisted value has the shape of {@link CsharpNamespaceFacts}. Both cache layers validate rows with it. */
export function isCsharpNamespaceFacts(value: unknown): value is CsharpNamespaceFacts {
  if (!value || typeof value !== "object") return false;
  const facts = value as { regions?: unknown; types?: unknown };
  return (
    Array.isArray(facts.regions) &&
    facts.regions.every(isCsharpNamespaceRegion) &&
    Array.isArray(facts.types) &&
    facts.types.every((type) => typeof type === "string")
  );
}
