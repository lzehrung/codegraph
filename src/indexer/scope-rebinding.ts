import type { Binding, Scope, ScopeIndex } from "./scope-types.js";
import type { ImportBinding } from "./types.js";

/**
 * A copy of `scope` whose import bindings name the replacement import objects, for a later index generation whose
 * module imports equal those that `scope` was built from: lookups compare a binding's import with the module's own
 * objects. Undefined when a binding names an import that `replacements` lacks, or a scope's parent is outside
 * `allScopes`. Bindings, scopes, scope maps, and binding groups are copied with their sharing kept, so `scope` still
 * serves its own generation. Occurrence arrays are shared: after the build, consumers replace them and never write to
 * them.
 */
export function scopeIndexWithImports(
  scope: ScopeIndex,
  replacements: ReadonlyMap<ImportBinding, ImportBinding>,
): ScopeIndex | undefined {
  const copies = new Map<Binding, Binding>();
  const copied: Binding[] = [];
  const copyOf = (binding: Binding): Binding => {
    let copy = copies.get(binding);
    if (!copy) {
      copy = { ...binding };
      copies.set(binding, copy);
      copied.push(binding);
    }
    return copy;
  };
  const groups = new Map<Binding[], Binding[]>();
  const groupOf = (group: Binding[]): Binding[] => {
    let copy = groups.get(group);
    if (!copy) {
      copy = group.map(copyOf);
      groups.set(group, copy);
    }
    return copy;
  };
  const maps = new Map<Map<string, Binding>, Map<string, Binding>>();
  const mapOf = (map: Map<string, Binding>): Map<string, Binding> => {
    let copy = maps.get(map);
    if (!copy) {
      copy = new Map();
      for (const [name, binding] of map) copy.set(name, copyOf(binding));
      maps.set(map, copy);
    }
    return copy;
  };
  const scopes = new Map<Scope, Scope>();
  for (const original of scope.allScopes) scopes.set(original, { ...original, map: mapOf(original.map) });
  for (const [original, copy] of scopes) {
    if (!original.parent) continue;
    const parent = scopes.get(original.parent);
    if (!parent) return undefined;
    copy.parent = parent;
  }
  const bindings = new Map<string, Binding[]>();
  for (const [name, group] of scope.bindings) bindings.set(name, groupOf(group));
  const cppQualifiedFunctionBindings = new Map<string, Binding[]>();
  for (const [name, group] of scope.cppQualifiedFunctionBindings)
    cppQualifiedFunctionBindings.set(name, groupOf(group));
  const all = scope.all.map(copyOf);
  // Linking can reach bindings no collection lists, which then join `copied` and are linked in turn.
  for (let at = 0; at < copied.length; at += 1) {
    const original = copied[at]!;
    const copy = copies.get(original)!;
    if (original.earlierSameScope) copy.earlierSameScope = copyOf(original.earlierSameScope);
    if (original.sameScopeFunctionBindings)
      copy.sameScopeFunctionBindings = groupOf(original.sameScopeFunctionBindings);
    if (!original.import) continue;
    const replacement = replacements.get(original.import);
    if (!replacement) return undefined;
    copy.import = replacement;
  }
  return { ...scope, bindings, all, allScopes: [...scopes.values()], cppQualifiedFunctionBindings };
}
