import type { SyntaxNodeLike } from "../../languages/types.js";
import { fileIdentityKey } from "../../util/paths.js";
import { createRustModuleBaseResolver, type RustModuleBaseResolver } from "../../util/resolution/rust.js";
import { computeMemoEntryAsync, linkMemoEntry, recordFileSystemSignature } from "../dependency-recorder.js";
import type { ImportBinding } from "../import-types.js";
import { definitionForBinding, getOrBuildScopeIndex } from "../navigation-local.js";
import { findClosestScopeBinding } from "../scope-lookup.js";
import { resolveExport } from "../navigation-resolve.js";
import type { ParsedFileContext } from "../parse-context.js";
import { tryEnsureParsedContextForIndex } from "../parsed-cache.js";
import { rustEnclosingModule, rustPathBefore } from "../scope-binding-policies/rust-modules.js";
import { closestContainingScope, rustTypeParameter } from "../scope-nodes.js";
import type { Binding, Scope } from "../scope-types.js";
import { bindsTypeParameter } from "../type-parameters.js";
import type { ModuleIndex, ProjectIndex, SymbolDef } from "../types.js";
import type { ReceiverSyntaxRules } from "./types.js";

type ItemTypes = Readonly<Record<string, true>>;
const NOMINAL_ITEMS: ItemTypes = { struct_item: true, enum_item: true, trait_item: true };
const SCOPE_ITEMS: ItemTypes = { ...NOMINAL_ITEMS, mod_item: true, union_item: true, type_item: true };
const LEAF_ITEMS: ItemTypes = {
  ...NOMINAL_ITEMS,
  union_item: true,
  type_item: true,
  function_item: true,
  const_item: true,
  static_item: true,
};
const PATH_ATOMS = new Set(["identifier", "type_identifier", "crate", "self", "super"]);

/** A module or block scope with the declaration that names it, or the item that a path ends at. */
type Location = {
  mod: ModuleIndex;
  parsed: ParsedFileContext;
  scope: Scope;
  item?: SyntaxNodeLike;
  module?: SymbolDef | null;
};
/** Undefined: the name is not bound there. Null: it is bound, but its target is not proven. */
type PathTarget = Location | null | undefined;

function locationOf(
  index: ProjectIndex,
  mod: ModuleIndex,
  parsed: ParsedFileContext,
  node: SyntaxNodeLike = parsed.tree.rootNode,
): Location {
  const scopes = getOrBuildScopeIndex(index, mod.file, parsed.source, parsed.sup, mod, parsed.tree);
  return { mod, parsed, scope: closestContainingScope(scopes, node) ?? scopes.allScopes[0]! };
}

async function loadRoot(index: ProjectIndex, file: string): Promise<Location | null> {
  const mod = index.byFile.get(fileIdentityKey(file));
  const parsed = mod && (await tryEnsureParsedContextForIndex(index, file));
  return mod && parsed ? locationOf(index, mod, parsed) : null;
}

function definitionAt({ mod, item, module }: Location): SymbolDef | null {
  if (!item) return module ?? null;
  const start = item.childForFieldName("name")?.startIndex;
  return mod.locals.find((def) => def.range.start.index === start) ?? null;
}

async function exportedItem(index: ProjectIndex, file: string, name: string): Promise<Location | null> {
  const found = resolveExport(index, file, name, { allowLocalFallback: false });
  if (found?.kind === "namespace") return loadRoot(index, found.file);
  const root = found && (await loadRoot(index, found.def.file));
  const start = found?.def.range.start.index;
  const item = start === undefined ? null : root?.parsed.tree.rootNode.descendantForIndex(start, start).parent;
  return root && item ? { ...root, item } : null;
}

/** The item, import or wildcard import that one scope binds a name to; `isLeaf` for the last name of a value path. */
async function itemAt(
  index: ProjectIndex,
  at: Location,
  name: string,
  depth: number,
  isLeaf: boolean,
): Promise<PathTarget> {
  if (depth > 12) return null;
  const { scope } = at;
  const normalize = at.parsed.sup.normalizeIdentifier;
  const items = isLeaf ? LEAF_ITEMS : SCOPE_ITEMS;
  let declared: Binding | undefined;
  let imp: ImportBinding | undefined;
  let crateOrFile: ImportBinding | undefined;
  for (let binding = scope.map.get(name); binding; binding = binding.earlierSameScope) {
    const written = binding.import;
    const type = binding.node?.parent?.type ?? "";
    if (written?.kind === "namespace" && normalize(written.from) === name) {
      if (crateOrFile && crateOrFile.resolved !== written.resolved) return null;
      crateOrFile = written;
    } else if (written) {
      // `use a::b::b;` beside `mod b;` imports a function or a macro of that module.
      const ownModule =
        written.kind === "named" && normalize(written.imported) === name && written.from.endsWith(`::${name}`);
      if (ownModule && !isLeaf) continue;
      if (imp) return null;
      imp = written;
    } else if (items[type]) {
      // Only two `mod name;` can name one thing, the file that `crateOrFile` compares.
      if (declared && (type !== "mod_item" || declared.module || binding.module)) return null;
      declared ??= binding;
    }
  }
  const item = declared?.node?.parent;
  const module =
    declared && item?.type === "mod_item" ? definitionForBinding(declared, at.mod.file, item, at.parsed.sup) : null;
  if (item && imp) return null;
  if (declared?.module) return { ...at, scope: declared.module, module };
  if (item && !module) return { ...at, item };
  if (crateOrFile && !imp) {
    const root = typeof crateOrFile.resolved === "string" ? await loadRoot(index, crateOrFile.resolved) : null;
    return root && { ...root, module };
  }
  // The import table omits `#[cfg(test)] mod x;`, so a use of that module falls back to its own binding.
  if (module) return undefined;
  if (imp) {
    const path = imp.from.split("::").map(normalize);
    if (imp.kind === "named") path.push(normalize(imp.imported));
    const target = await resolvePath(index, at, path, depth + 1, isLeaf);
    if (target !== undefined || typeof imp.resolved !== "string") return target ?? null;
    return imp.kind === "named" ? exportedItem(index, imp.resolved, imp.imported) : loadRoot(index, imp.resolved);
  }
  let hit: Location | undefined;
  for (const star of scope.starImports ?? []) {
    const from = await resolvePath(index, at, star.from.split("::").slice(0, -1).map(normalize), depth + 1);
    const found = from && !from.item ? await itemAt(index, from, name, depth + 1, isLeaf) : undefined;
    if (found === null) return null;
    if (found && hit && (found.item ?? found.scope) !== (hit.item ?? hit.scope)) return null;
    hit = found ?? hit;
  }
  const opensParent = scope.node.type === "declaration_list" && !scope.gate;
  if (hit || !opensParent) return hit;
  return itemAt(index, { ...at, scope: rustEnclosingModule(scope.parent)! }, name, depth + 1, isLeaf);
}

type RustModuleHead = "crate" | "super";
type RustModuleBases = {
  resolve: RustModuleBaseResolver;
  crate: Map<string, Promise<string | null>>;
  super: Map<string, Promise<string | null>>;
};
const rustModuleBases = new WeakMap<ProjectIndex, RustModuleBases>();

function memoRustPath<T>(
  index: ProjectIndex,
  entries: Map<string, Promise<T>>,
  key: string,
  compute: () => Promise<T>,
) {
  const existing = entries.get(key);
  if (existing) {
    linkMemoEntry(index, entries, key);
    return existing;
  }
  const value = computeMemoEntryAsync(index, entries, key, compute);
  entries.set(key, value);
  return value;
}

/** The starting file of a crate-relative path, shared by navigation and the detailed graph. */
export function rustModuleBase(
  index: ProjectIndex,
  file: string,
  head: RustModuleHead,
  levels = 1,
): Promise<string | null> {
  const projectRoot = index.projectRoot;
  if (!projectRoot) return Promise.resolve(null);
  let bases = rustModuleBases.get(index);
  if (!bases) {
    bases = {
      resolve: createRustModuleBaseResolver(
        projectRoot,
        (entries, key, compute) => memoRustPath(index, entries, key, compute),
        recordFileSystemSignature,
      ),
      crate: new Map(),
      super: new Map(),
    };
    rustModuleBases.set(index, bases);
  }
  const { resolve } = bases;
  const fileKey = fileIdentityKey(file);
  const key = levels === 1 ? fileKey : `${fileKey}\0${levels}`;
  return memoRustPath(index, bases[head], key, () => resolve(file, head, levels));
}

/** Walks a path from a scope: relative segments climb modules, the first name climbs blocks, the rest are members. */
async function resolvePath(
  index: ProjectIndex,
  at: Location,
  path: readonly string[],
  depth = 0,
  endsInLeaf = false,
): Promise<PathTarget> {
  const [head] = path;
  if (!head || depth > 12) return null;
  let found: PathTarget = at;
  let next = 0;
  if (head === "self" || head === "super" || head === "crate") {
    let levels = 0;
    while (path[levels] === "super") levels += 1;
    next = levels || 1;
    let scope = rustEnclosingModule(at.scope)!;
    for (; levels && scope.parent; levels -= 1) scope = rustEnclosingModule(scope.parent)!;
    found = { ...at, scope, module: null };
    if (levels || head === "crate") {
      const base = await rustModuleBase(index, at.mod.file, levels ? "super" : "crate", levels || 1);
      // Without a manifest or a conventional crate root, a crate path can only be read from this file.
      const file = base ?? (levels ? null : at.mod.file);
      found = file ? await loadRoot(index, file) : null;
    }
  }
  for (let position = next; position < path.length; position += 1) {
    if (!found || found.item) return found && null;
    const from: Location = found;
    const isLeaf = endsInLeaf && position === path.length - 1;
    found = undefined;
    for (let scope: Scope | undefined = from.scope; scope && found === undefined; ) {
      found = await itemAt(index, { ...from, scope }, path[position]!, depth, isLeaf);
      scope = position || scope.node.type === "declaration_list" ? undefined : scope.parent;
    }
  }
  return found;
}

/** A provided method needs its trait's own name to bind that trait in the caller's scope. */
export async function rustTraitVisible(
  index: ProjectIndex,
  { mod, parsed, node }: { mod: ModuleIndex; parsed: ParsedFileContext; node: SyntaxNodeLike },
  trait: SymbolDef,
): Promise<boolean> {
  const name = parsed.sup.normalizeIdentifier(trait.localName);
  const location = await resolvePath(index, locationOf(index, mod, parsed, node), [name]);
  return (
    location?.item?.type === "trait_item" &&
    location.mod.file === trait.file &&
    location.item.childForFieldName("name")?.startIndex === trait.range.start.index
  );
}

/** The item that a path names at `node`; a name before `::` can only be a module or a type. */
export async function rustPathItem(
  index: ProjectIndex,
  mod: ModuleIndex,
  parsed: ParsedFileContext,
  node: SyntaxNodeLike,
): Promise<SymbolDef | null> {
  const { parent } = node;
  const { normalizeIdentifier } = parsed.sup;
  if (!parent || rustTypeParameter(node, normalizeIdentifier)) return null;
  const before = rustPathBefore(node, true);
  if (parent.type === "token_tree" && before?.[0] !== "crate") return null;
  const named = parent.childForFieldName("name")?.id === node.id ? parent : node;
  const { parent: around } = named;
  const isLeaf =
    parent.type === "token_tree"
      ? node.nextSibling?.type !== "::"
      : around?.type !== "use_wildcard" && around?.childForFieldName("path")?.id !== named.id;
  if (!before && isLeaf) return null;
  const path = [...(before ?? []), node.text].map(normalizeIdentifier);
  const location = await resolvePath(index, locationOf(index, mod, parsed, node), path, 0, isLeaf);
  return location ? definitionAt(location) : null;
}

/** The type a struct expression or a tuple-struct call constructs. */
export function rustConstructionType(value: SyntaxNodeLike): SyntaxNodeLike | null {
  if (value.type === "struct_expression") return value.childForFieldName("name");
  const callee = value.type === "call_expression" ? value.childForFieldName("function") : null;
  return callee?.type === "identifier" ? callee : null;
}

function pathSegments(node: SyntaxNodeLike, normalize: (s: string) => string): string[] | null {
  if (PATH_ATOMS.has(node.type)) return [normalize(node.text)];
  if (node.type !== "scoped_identifier" && node.type !== "scoped_type_identifier") return null;
  const left = node.childForFieldName("path");
  const right = node.childForFieldName("name");
  const parts = left && pathSegments(left, normalize);
  if (!parts || !right) return null;
  parts.push(normalize(right.text));
  return parts;
}

function dereferencedType(type: SyntaxNodeLike | null): SyntaxNodeLike | null {
  while (type?.type === "reference_type") type = type.childForFieldName("type");
  return type;
}

function concreteWrittenType(type: SyntaxNodeLike | null): SyntaxNodeLike | null {
  return dereferencedType(type)?.type === "generic_type" ? null : type;
}

/** An impl's span, target type and implemented project trait; `open` when it covers every instantiation. */
export type RustImpl = { start: number; end: number; def: SymbolDef; open: boolean; trait: SymbolDef | null };
const rustImplsByFile = new WeakMap<ProjectIndex, Map<string, Promise<RustImpl[]>>>();

async function readImpl(
  index: ProjectIndex,
  mod: ModuleIndex,
  parsed: ParsedFileContext,
  impl: SyntaxNodeLike,
): Promise<RustImpl | null> {
  const type = impl.childForFieldName("type");
  const def = type && (await rustWrittenTypeOwner(index, mod, parsed, type));
  if (!type || !def) return null;
  const args = type.childForFieldName("type_arguments")?.namedChildren;
  const parameters = impl.childForFieldName("type_parameters")?.namedChildren;
  const open =
    !args ||
    (parameters?.length === args.length &&
      args.every((arg, position) => parameters[position]?.childForFieldName("name")?.text === arg.text));
  const written = impl.childForFieldName("trait");
  const trait = written && (await rustWrittenTypeOwner(index, mod, parsed, written));
  return { start: impl.startIndex, end: impl.endIndex, def, open, trait };
}

/** The declaring module, not each receiver's use, determines the targets and specialization of a file's impls. */
export function rustFileImpls(index: ProjectIndex, mod: ModuleIndex, parsed: ParsedFileContext): Promise<RustImpl[]> {
  let files = rustImplsByFile.get(index);
  if (!files) rustImplsByFile.set(index, (files = new Map()));
  const key = fileIdentityKey(mod.file);
  return memoRustPath(index, files, key, async () => {
    const impls: RustImpl[] = [];
    const visit = async (scope: SyntaxNodeLike): Promise<void> => {
      for (const node of scope.namedChildren) {
        const body = node.type === "mod_item" ? node.childForFieldName("body") : null;
        if (body) await visit(body);
        const impl = node.type === "impl_item" ? await readImpl(index, mod, parsed, node) : null;
        if (impl) impls.push(impl);
      }
    };
    await visit(parsed.tree.rootNode);
    return impls;
  });
}

/** An impl inside a function body is read on its own. */
export async function rustImplTarget(
  index: ProjectIndex,
  mod: ModuleIndex,
  parsed: ParsedFileContext,
  impl: SyntaxNodeLike,
): Promise<RustImpl | null> {
  const impls = await rustFileImpls(index, mod, parsed);
  return impls.find((entry) => entry.start === impl.startIndex) ?? readImpl(index, mod, parsed, impl);
}

export async function rustWrittenTypeOwner(
  index: ProjectIndex,
  mod: ModuleIndex,
  parsed: ParsedFileContext,
  type: SyntaxNodeLike,
): Promise<SymbolDef | null> {
  let nominal = dereferencedType(type);
  if (!nominal) return null;
  if (nominal.text === "Self" || nominal.type === "self") {
    for (let owner = nominal.parent; owner; owner = owner.parent) {
      if (owner.type === "mod_item") break;
      if (owner.type === "trait_item") {
        const name = owner.childForFieldName("name");
        return mod.locals.find((def) => def.range.start.index === name?.startIndex) ?? null;
      }
      if (owner.type === "impl_item") {
        const target = owner.childForFieldName("type");
        if (!target || nominal.startIndex < target.endIndex) return null;
        if (type.parent?.type === "function_item" && !concreteWrittenType(target)) return null;
        return (await rustImplTarget(index, mod, parsed, owner))?.def ?? null;
      }
    }
    return null;
  }
  // The outer name can own members; no argument or bound can supply a different owner.
  while (nominal && (nominal.type === "generic_type" || nominal.type === "generic_type_with_turbofish")) {
    nominal = nominal.childForFieldName("type");
  }
  if (!nominal) return null;
  const segments = pathSegments(nominal, parsed.sup.normalizeIdentifier);
  if (!segments || bindsTypeParameter(segments[0]!, nominal, parsed.source, parsed.sup)) return null;
  const location = await resolvePath(index, locationOf(index, mod, parsed, nominal), segments);
  if (!location?.item || !NOMINAL_ITEMS[location.item.type]) return null;
  const parent = nominal.parent;
  if (
    nominal.type === "identifier" &&
    (parent?.type === "field_expression" || parent?.type === "let_declaration" || parent?.type === "call_expression")
  ) {
    if (location.item.type !== "struct_item") return null;
    const body = location.item.childForFieldName("body");
    if (parent.type === "call_expression" ? body?.type !== "ordered_field_declaration_list" : !!body) return null;
    const scope = getOrBuildScopeIndex(index, mod.file, parsed.source, parsed.sup, mod, parsed.tree);
    const binding = findClosestScopeBinding(scope, nominal.text, nominal, parsed.sup);
    if (binding && !binding.import && binding.node?.type !== "type_identifier") return null;
  }
  return definitionAt(location);
}

export const rustReceiverSyntax: ReceiverSyntaxRules = {
  writtenType(name) {
    const parent = name.parent;
    if (parent?.type === "field_declaration") return concreteWrittenType(parent.childForFieldName("type"));
    if (parent?.type !== "let_declaration" && parent?.type !== "parameter") return null;
    if (parent.childForFieldName("pattern")?.id !== name.id) return null;
    const type = parent.childForFieldName("type");
    if (type || parent.type === "parameter") return type;
    // A qualified struct expression names its type; other initializers use the shared construction forms.
    const value = parent.childForFieldName("value");
    return (value?.type === "struct_expression" && value.childForFieldName("name")) || undefined;
  },
  writtenTypeOwner: rustWrittenTypeOwner,
  declaredReturn: {
    atDeclaration: true,
    binding(node, receiverName, support) {
      if (node.type !== "let_declaration" || node.childForFieldName("type")) return null;
      const target = node.childForFieldName("pattern");
      if (
        target?.type !== "identifier" ||
        support.normalizeIdentifier(target.text) !== support.normalizeIdentifier(receiverName)
      )
        return null;
      const value = node.childForFieldName("value");
      if (value?.type !== "call_expression") return null;
      const called = value.childForFieldName("function");
      const callee = called?.type === "scoped_identifier" ? called.childForFieldName("name") : called;
      if (callee?.type === "identifier") return { target, callee, count: 1, position: 0 };
      return null;
    },
    type(name) {
      const declaration = name.parent;
      return declaration?.type === "function_item" && !declaration.childForFieldName("type_parameters")
        ? concreteWrittenType(declaration.childForFieldName("return_type"))
        : null;
    },
  },
};
