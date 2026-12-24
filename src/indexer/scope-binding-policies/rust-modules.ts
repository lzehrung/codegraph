/** The inline modules of a Rust file as lookup scopes: where an import binds, and which module of the file a path reads. */
import type { SyntaxNodeLike } from "../../languages/types.js";
import { containsNode, isCommentNode } from "../../util/ast.js";
import type { ImportBinding } from "../import-types.js";
import type { Binding, Scope } from "../scope-types.js";

const IMPORT_STATEMENTS: Readonly<Record<string, true>> = {
  use_declaration: true,
  mod_item: true,
  extern_crate_declaration: true,
};

const PATH_SEGMENTS: Readonly<Record<string, true>> = { identifier: true, crate: true, self: true, super: true };

/** `Self::` and `<T as Trait>::` name a type, not a module. A leading `::` names a package. */
const TYPE_PATH = /^(?:Self$|<)/;

/** `use super::*` lets the names of the parent module through. */
export function rustOpensParent(imp: ImportBinding): boolean {
  return imp.kind === "star" && imp.from === "super::*";
}

function importStatement(imp: ImportBinding | undefined, root: SyntaxNodeLike): SyntaxNodeLike | null {
  const at = imp?.rustStatementStartIndex;
  let node = at === undefined ? null : (root.descendantForIndex?.(at, at) ?? null);
  while (node && !IMPORT_STATEMENTS[node.type]) node = node.parent;
  return node;
}

/** The block, module body or file an import binds in; null for a name that a wildcard expanded into. */
export function rustImportOwner(imp: ImportBinding, root: SyntaxNodeLike): SyntaxNodeLike | null {
  return importStatement(imp, root)?.parent ?? null;
}

/** Whether a wildcard import in `scope` sees this name of `module`: every name of an outer module, else a public one. */
export function rustNameReaches(scope: Scope, module: Scope, binding: Binding, root: SyntaxNodeLike): boolean {
  if (containsNode(module.node, scope.node)) return true;
  const declaration = binding.import ? importStatement(binding.import, root) : binding.node?.parent;
  return !!declaration?.namedChildren.some((child) => child.type === "visibility_modifier");
}

export function rustEnclosingModule(scope: Scope | undefined): Scope | undefined {
  while (scope?.parent && scope.node.type !== "declaration_list") scope = scope.parent;
  return scope;
}

/** Two modules of one name belong to two build configurations; a path known to stay in the file keeps the last one. */
function moduleNamed(scope: Scope, name: string, stays: boolean): Scope | undefined {
  let module: Scope | undefined;
  for (let binding = scope.map.get(name); binding; binding = binding.earlierSameScope) {
    if (module && binding.module && !stays) return undefined;
    module ??= binding.module;
  }
  return module;
}

/** A nonterminal segment in `use a::b::C`, `a::b::C`, or `use a::b::{C}`. */
export function rustModulePathSegment(node: SyntaxNodeLike): boolean {
  let prefix = node;
  let parent = node.parent;
  if (parent?.type === "scoped_identifier" && parent.childForFieldName("name")?.id === node.id) {
    prefix = parent;
    parent = parent.parent;
  }
  return (
    (parent?.type === "scoped_identifier" ||
      parent?.type === "scoped_type_identifier" ||
      parent?.type === "scoped_use_list") &&
    parent.childForFieldName("path")?.id === prefix.id
  );
}

/** The name under which `use a::b as c` binds `b`, at its source name. */
export function rustImportAlias(name: SyntaxNodeLike): string | undefined {
  const inPath = name.parent?.type === "scoped_identifier" && name.parent.childForFieldName("name")?.id === name.id;
  const clause = inPath ? name.parent?.parent : name.parent;
  if (clause?.type !== "use_as_clause" || (!inPath && clause.parent?.type !== "use_list")) return undefined;
  const alias = clause.childForFieldName("alias");
  return alias?.id === name.id ? undefined : alias?.text;
}

function previousToken(node: SyntaxNodeLike): SyntaxNodeLike | null | undefined {
  let token = node.previousSibling;
  while (token && isCommentNode(token)) token = token.previousSibling;
  return token;
}

/** The path before a name among the unparsed tokens of a macro call. */
function tokensBefore(name: SyntaxNodeLike): string[] | undefined {
  const before: string[] = [];
  for (let separator = previousToken(name); separator?.type === "::"; ) {
    const segment = previousToken(separator);
    if (!segment || !PATH_SEGMENTS[segment.type]) break;
    before.unshift(segment.text);
    separator = previousToken(segment);
  }
  return before.length ? before : undefined;
}

/** The segments before `name` in a path, with those of the `use` lists around it; undefined for any other name. */
export function rustPathBefore(name: SyntaxNodeLike, includeAliasedSource = false): string[] | undefined {
  if (name.parent?.type === "token_tree") return tokensBefore(name);
  const before: string[] = [];
  let leaf = true;
  let child = name;
  for (let parent = name.parent; parent; child = parent, parent = parent.parent) {
    const type = parent.type;
    if (type === "use_wildcard") leaf = false;
    if (type === "use_list" || type === "use_as_clause" || type === "use_wildcard") continue;
    // Plain and grouped import leaves keep their indexed binding. Positioned lookup can try the ungrouped alias path.
    if (type === "use_declaration" && leaf && !(includeAliasedSource && child.type === "use_as_clause"))
      return undefined;
    if (type !== "scoped_identifier" && type !== "scoped_type_identifier" && type !== "scoped_use_list") break;
    const path = parent.childForFieldName("path");
    if (path?.id === child.id) leaf = false;
    else if (path) {
      // The scopes hold an impl's constants beside the other names of the module, and none of its types.
      if (type === "scoped_identifier" && TYPE_PATH.test(path.text)) return undefined;
      before.unshift(...path.text.split("::"));
    }
  }
  return before.length ? before : undefined;
}

/**
 * The module of this file that `path` names from `from`; null when it leaves the file, undefined when unproven. The
 * scopes of one file cannot place `crate`, unless the caller knows that the path returns to this file.
 */
export function rustModuleAt(
  from: Scope,
  path: readonly string[],
  normalize: (name: string) => string,
  returns = false,
): Scope | null | undefined {
  let scope = rustEnclosingModule(from)!;
  for (const [position, segment] of path.entries()) {
    if (segment === "self") continue;
    if (segment === "super") {
      const parent = rustEnclosingModule(scope.parent);
      if (!parent) return null;
      scope = parent;
    } else if (segment === "crate") {
      if (!returns) return null;
      while (scope.parent) scope = scope.parent;
    } else if (!segment || TYPE_PATH.test(segment)) {
      return null;
    } else {
      const name = normalize(segment);
      let named = position ? moduleNamed(scope, name, returns) : undefined;
      for (let outer: Scope | undefined = position ? undefined : from; outer && !named; ) {
        named = moduleNamed(outer, name, returns);
        outer = outer.gate ? undefined : outer.parent;
      }
      // A crate path also spells the modules that lead to this file.
      if (!named && path[0] !== "crate") return undefined;
      scope = named ?? scope;
    }
  }
  return scope;
}

/** Whether `binding` holds `imp`, also as the import beside the `mod name;` that declares its module. */
export function rustBindsImport(binding: Binding | null | undefined, imp: ImportBinding | undefined): boolean {
  if (imp?.rustStatementStartIndex === undefined) return false;
  while (binding && binding.import !== imp) binding = binding.earlierSameScope;
  return !!binding;
}

/** The wildcard imports a name in `from` can come from. */
export function rustStarImports(from: Scope | undefined): ImportBinding[] {
  const imports: ImportBinding[] = [];
  for (let scope = from; scope; scope = scope.gate ? undefined : scope.parent) {
    if (scope.starImports) imports.push(...scope.starImports);
  }
  return imports;
}
