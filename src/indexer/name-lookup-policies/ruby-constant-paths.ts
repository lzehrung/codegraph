import type { RubyConstantReference } from "../member-lookup-policies/ruby-owner-types.js";
import type { LocalExportRef, LocalExportTable } from "../import-name-types.js";

function declares(table: LocalExportTable, name: string): boolean {
  return !!table.get(name)?.some(({ entry }) => entry.rubyConstant);
}

function writtenReference(written: string, namespaces: readonly string[]): RubyConstantReference {
  const names = written.split("::");
  if (names[0] === "") return { names: names.slice(1), namespaces, anchor: "top-level" };
  if (names[0] === "self") return { names: names.slice(1), namespaces, anchor: "self" };
  return { names, namespaces, anchor: "lexical" };
}

/** A bare opening declares a child. Only a qualifier reads a name, using the same lookup as a use in the body. */
function opening(scopes: string[], written: string, table?: LocalExportTable, seen?: Set<string>): string {
  const split = written.indexOf("::");
  const parent = scopes.at(-1);
  if (split < 0) return parent ? `${parent}::${written}` : written;
  if (written.startsWith("self::")) return parent ? parent + written.slice(4) : "";
  const absolute = !split;
  const first = absolute ? written.indexOf("::", 2) : split;
  if (first < 0) return written.slice(2);
  if (!table) return absolute ? written.slice(2) : written;
  const root = rubyLookupPath(table, writtenReference(written.slice(0, first), scopes), seen);
  return root ? root + written.slice(first) : "";
}

function nesting(headers: readonly string[], table?: LocalExportTable, seen?: Set<string>): string[] | null {
  const scopes: string[] = [];
  for (const header of headers) {
    if (!header) return null;
    const name = opening(scopes, header, table, seen);
    if (!name) return null;
    scopes.push(name);
  }
  return scopes;
}

/** Without the project table, only the source spelling is known for a relative qualified opening. */
export function rubyOpeningPath(headers: readonly string[], written: string, table?: LocalExportTable): string {
  const scopes = nesting(headers, table);
  return scopes && written ? opening(scopes, written, table) : "";
}

/**
 * A later opening can declare an earlier one's root, e.g. `B::C` before `A::B` inside A.
 * Revisit only relative openings until their paths settle, never mutating the per-file facts.
 * A chain has at most one step per opening. Cyclic evidence cannot place a declaration.
 */
export function placeRubyOpenings(openings: LocalExportRef[], table: Map<string, LocalExportRef[]>): void {
  const placedNames: string[] = [];
  for (let pass = 0; pass <= openings.length; pass++) {
    let changed = false;
    for (const [i, ref] of openings.entries()) {
      const fact = ref.entry.rubyConstant!;
      const name = rubyOpeningPath(fact.headers!, fact.opening!, table);
      const previousName = placedNames[i];
      if (name === (previousName ?? "")) continue;
      if (previousName) {
        const list = table.get(previousName)!;
        list.splice(list.indexOf(ref), 1);
        if (!list.length) table.delete(previousName);
      }
      if (name && pass < openings.length) {
        const list = table.get(name);
        if (list) list.push(ref);
        else table.set(name, [ref]);
      }
      placedNames[i] = name;
      changed = true;
    }
    if (!changed) break;
  }
}

export function rubyReference(
  written: string,
  headers: string[],
  table: LocalExportTable,
): RubyConstantReference | null {
  const scopes = nesting(headers, table);
  return scopes && writtenReference(written, scopes);
}

/** A path needs one kind, but not a unique opening, to act as a namespace. */
function namespaceKind(table: LocalExportTable, name: string): "class" | "module" | null {
  let kind: "class" | "module" | undefined;
  for (const { entry } of table.get(name) ?? []) {
    const fact = entry.rubyConstant;
    if (!fact) continue;
    if (fact.kind === "assignment" || (kind && kind !== fact.kind)) return null;
    kind = fact.kind;
  }
  return kind ?? null;
}

/** No indexed ancestor can supply a different target if the only declaration is at top level. */
function hasNestedDeclaration(table: LocalExportTable, name: string): boolean {
  const suffix = `::${name}`;
  for (const candidate of table.keys()) if (candidate.endsWith(suffix) && declares(table, candidate)) return true;
  return false;
}

/** Missing external ancestors have no indexed members. A computed or conflicting project ancestor is uncertain. */
function inheritedPath(
  table: LocalExportTable,
  owner: string,
  name: string,
  seen: Set<string>,
  superclassOnly = false,
): string | null | undefined {
  const key = `${owner}::${name}:${superclassOnly}`;
  if (seen.has(key)) return null;
  seen.add(key);
  try {
    let superclass: string | undefined;
    let mixed: string | undefined;
    for (const { entry } of table.get(owner) ?? []) {
      const fact = entry.rubyConstant;
      if (!fact || (fact.superclass === undefined && (superclassOnly || !fact.mixins))) continue;
      const outer = nesting(fact.headers ?? [], table, seen);
      if (!outer) return null;
      if (fact.superclass !== undefined) {
        if (!fact.superclass) return null;
        const parent = rubyLookupPath(table, writtenReference(fact.superclass, outer), seen);
        if (parent === null) return null;
        if (parent) {
          if (namespaceKind(table, parent) !== "class" || (superclass && superclass !== parent)) return null;
          superclass = parent;
        }
      }
      if (superclassOnly || !fact.mixins) continue;
      outer.push(owner);
      for (const mixin of fact.mixins) {
        if (!mixin) return null;
        // An include argument can see a constant of the superclass, not one supplied by the include itself.
        const path = rubyLookupPath(table, writtenReference(mixin, outer), seen, true);
        if (path === undefined) continue;
        if (!path || namespaceKind(table, path) !== "module") return null;
        const member = `${path}::${name}`;
        const found = declares(table, member) ? member : inheritedPath(table, path, name, seen);
        if (found === null || (mixed && found && mixed !== found)) return null;
        mixed ??= found;
      }
    }
    if (mixed || !superclass) return mixed;
    const member = `${superclass}::${name}`;
    return declares(table, member) ? member : inheritedPath(table, superclass, name, seen);
  } finally {
    seen.delete(key);
  }
}

/** The first segment alone searches lexical scopes, then ancestors, then top level. Null means unresolved evidence. */
export function rubyLookupPath(
  table: LocalExportTable,
  { anchor, namespaces, names }: RubyConstantReference,
  seen?: Set<string>,
  superclassOnly = false,
): string | null | undefined {
  const first = names[0]!;
  let path: string | undefined;
  const owner = namespaces.at(-1);
  if (anchor === "self") {
    if (!owner) return null;
    path = `${owner}::${first}`;
  } else if (anchor === "lexical") {
    for (let i = namespaces.length - 1; i >= 0; i--) {
      const candidate = `${namespaces[i]}::${first}`;
      if (declares(table, candidate)) {
        path = candidate;
        break;
      }
    }
    if (!path && owner && namespaceKind(table, owner) === "class") {
      const inherited = inheritedPath(table, owner, first, seen ?? new Set(), superclassOnly);
      if (inherited === null && hasNestedDeclaration(table, first)) return null;
      path = inherited ?? first;
    }
  }
  path ??= first;
  for (let i = 1; i < names.length; i++) {
    if (!declares(table, path)) return undefined;
    if (!namespaceKind(table, path)) return null;
    path += `::${names[i]}`;
  }
  return declares(table, path) ? path : undefined;
}
