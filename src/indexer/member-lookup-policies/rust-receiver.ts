import type { SyntaxNodeLike } from "../../languages/types.js";
import { fileIdentityKey } from "../../util/paths.js";
import { createRustModuleBaseResolver, type RustModuleBaseResolver } from "../../util/resolution/rust.js";
import { computeMemoEntryAsync, linkMemoEntry, recordFileSystemSignature } from "../dependency-recorder.js";
import { getOrBuildScopeIndex } from "../navigation-local.js";
import { findClosestScopeBinding } from "../scope-lookup.js";
import { resolveExport } from "../navigation-resolve.js";
import type { ParsedFileContext } from "../parse-context.js";
import { tryEnsureParsedContextForIndex } from "../parsed-cache.js";
import { bindsTypeParameter } from "../type-parameters.js";
import type { ModuleIndex, ProjectIndex, SymbolDef } from "../types.js";
import type { ReceiverSyntaxRules } from "./types.js";

const NOMINAL_ITEMS: Readonly<Record<string, true>> = { struct_item: true, enum_item: true, trait_item: true };
const SCOPE_ITEMS: Readonly<Record<string, true>> = {
  ...NOMINAL_ITEMS,
  mod_item: true,
  union_item: true,
  type_item: true,
};
const PATH_ATOMS = new Set(["identifier", "type_identifier", "crate", "self", "super"]);

type Location = { mod: ModuleIndex; parsed: ParsedFileContext; node: SyntaxNodeLike };

async function loadRoot(index: ProjectIndex, file: string): Promise<Location | null> {
  const mod = index.byFile.get(fileIdentityKey(file));
  const parsed = mod && (await tryEnsureParsedContextForIndex(index, file));
  return mod && parsed ? { mod, parsed, node: parsed.tree.rootNode } : null;
}

function scopeAt(node: SyntaxNodeLike): boolean {
  return (
    node.type === "block" ||
    node.type === "source_file" ||
    (node.type === "declaration_list" && node.parent?.type === "mod_item")
  );
}

/** Only the named leaf of a use tree can supply this scope's binding. */
function usePath(node: SyntaxNodeLike, name: string, normalize: (s: string) => string): string[] | null | undefined {
  if (node.type === "use_list") {
    let hit: string[] | undefined;
    for (const child of node.namedChildren) {
      const candidate = usePath(child, name, normalize);
      if (candidate === null || (candidate && hit)) return null;
      if (candidate) hit = candidate;
    }
    return hit;
  }
  if (node.type === "scoped_use_list") {
    const prefix = node.childForFieldName("path");
    const parts = prefix && pathSegments(prefix, normalize);
    const list = node.childForFieldName("list");
    const leaf = list && usePath(list, name, normalize);
    // `a::{self}` binds the module `a`.
    if (leaf === undefined && parts?.at(-1) === name && list?.namedChildren.some((child) => child.type === "self"))
      return parts;
    if (!leaf) return leaf;
    return parts ? parts.concat(leaf) : null;
  }
  const spelled = node.childForFieldName("alias") ?? node.childForFieldName("name") ?? node;
  if (spelled.type !== "identifier" || normalize(spelled.text) !== name) return;
  const path = node.type === "use_as_clause" ? node.childForFieldName("path") : node;
  return path && pathSegments(path, normalize);
}

/** The module paths a use tree imports with `*`. */
function useGlobs(node: SyntaxNodeLike, normalize: (s: string) => string, prefix: string[], out: string[][]): void {
  if (node.type === "use_list") {
    for (const child of node.namedChildren) useGlobs(child, normalize, prefix, out);
    return;
  }
  if (node.type !== "use_wildcard" && node.type !== "scoped_use_list") return;
  const path = node.type === "use_wildcard" ? node.namedChildren[0] : node.childForFieldName("path");
  const parts = path ? pathSegments(path, normalize) : [];
  const list = node.childForFieldName("list");
  if (parts && list) useGlobs(list, normalize, prefix.concat(parts), out);
  else if (parts && node.type === "use_wildcard") out.push(prefix.concat(parts));
}

/** A name that no item or named import declares can come from one glob import of an in-project module. */
async function globItem(
  index: ProjectIndex,
  at: Location,
  globs: readonly string[][],
  name: string,
  depth: number,
): Promise<Location | null | undefined> {
  let hit: Location | undefined;
  for (const glob of globs) {
    const target = await resolvePath(index, at, glob, depth + 1);
    const found = target && scopeAt(target.node) ? await itemAt(index, target, name, depth + 1) : undefined;
    if (found === null) return null;
    if (found && hit && (found.mod !== hit.mod || found.node.startIndex !== hit.node.startIndex)) return null;
    hit = found ?? hit;
  }
  return hit;
}

/** Search only the direct items and use declarations of a single lexical scope. */
async function itemAt(
  index: ProjectIndex,
  at: Location,
  name: string,
  depth: number,
): Promise<Location | null | undefined> {
  if (depth > 12) return null;
  const { mod, parsed, node } = at;
  const normalize = parsed.sup.normalizeIdentifier;
  let item: SyntaxNodeLike | undefined;
  let alias: string[] | undefined;
  const globs: string[][] = [];
  for (const child of node.namedChildren) {
    if (child.type === "use_declaration") {
      const argument = child.childForFieldName("argument");
      if (!argument) continue;
      useGlobs(argument, normalize, [], globs);
      const imported = usePath(argument, name, normalize);
      if (imported === null || (imported && alias)) return null;
      if (imported) alias = imported;
      continue;
    }
    if (!SCOPE_ITEMS[child.type]) continue;
    const declared = child.childForFieldName("name");
    if (!declared || normalize(declared.text) !== name) continue;
    if (item) return null;
    item = child;
  }
  if (item && alias) return null;
  if (item?.type === "mod_item") {
    const body = item.childForFieldName("body");
    if (body) return { mod, parsed, node: body };
    // A `mod name;` binding comes from `name`; a `use a::{self}` binding of the same name does not.
    const external = mod.imports.filter(
      (binding) =>
        binding.kind === "namespace" && normalize(binding.localNS) === name && normalize(binding.from) === name,
    );
    // The import table omits `#[cfg(test)] mod x;`, so a use of that module falls back to its own binding.
    if (!external.length) return undefined;
    const file = external.length === 1 ? external[0]?.resolved : undefined;
    return typeof file === "string" ? loadRoot(index, file) : null;
  }
  if (item) return { mod, parsed, node: item };
  if (!alias) return globItem(index, at, globs, name, depth);
  if (alias.length === 1 && alias[0] === name) return null;
  const target = await resolvePath(index, at, alias, depth + 1);
  if (target !== undefined) return target;
  const imported = alias.at(-1)!;
  const from = alias.slice(0, -1).join("::");
  const binding = mod.imports.find(
    (imp) => imp.kind === "named" && normalize(imp.imported) === imported && normalize(imp.from) === from,
  );
  if (typeof binding?.resolved !== "string") return null;
  const found = resolveExport(index, binding.resolved, imported, { allowLocalFallback: false });
  if (found?.kind === "namespace") return loadRoot(index, found.file);
  if (found?.kind !== "resolved") return null;
  const root = await loadRoot(index, found.def.file);
  const start = found.def.range.start.index;
  const declaration = start === undefined ? null : root?.parsed.tree.rootNode.descendantForIndex(start, start).parent;
  return root && declaration ? { ...root, node: declaration } : null;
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

async function resolvePath(
  index: ProjectIndex,
  at: Location,
  [head, ...tail]: readonly string[],
  depth: number,
): Promise<Location | null | undefined> {
  if (!head || depth > 12) return null;
  let root: Location | null | undefined;
  let levels = head === "super" ? 1 : 0;
  let tailStart = 0;
  while (levels && tail[tailStart] === "super") {
    levels += 1;
    tailStart += 1;
  }
  if (head !== "crate") {
    for (let scope: SyntaxNodeLike | null = at.node; scope; scope = scope.parent) {
      if (!scopeAt(scope)) continue;
      if (head === "super") {
        if (scope.type === "block") continue;
        if (levels) {
          if (scope.type === "source_file") break;
          levels -= 1;
          continue;
        }
        // Repeated climbs use the same file-level boundary as import resolution.
        if (tailStart && scope.type !== "source_file") return null;
        root = { ...at, node: scope };
      } else if (head === "self") {
        if (scope.type === "block") continue;
        root = { ...at, node: scope };
      } else root = await itemAt(index, { ...at, node: scope }, head, depth);
      if (root !== undefined || scope.type !== "block") break;
    }
  }
  if (root === undefined && (head === "crate" || head === "super")) {
    const file = await rustModuleBase(index, at.mod.file, head, levels || 1);
    root = file ? await loadRoot(index, file) : null;
  }
  for (let i = tailStart; i < tail.length; i += 1) {
    if (!root || !scopeAt(root.node)) return root === undefined ? undefined : null;
    root = await itemAt(index, root, tail[i]!, depth);
  }
  return root;
}

/** A provided method needs its trait's own name to bind that trait in the caller's scope. */
export async function rustTraitVisible(index: ProjectIndex, at: Location, trait: SymbolDef): Promise<boolean> {
  const location = await resolvePath(index, at, [at.parsed.sup.normalizeIdentifier(trait.localName)], 0);
  return (
    location?.node.type === "trait_item" &&
    location.mod.file === trait.file &&
    location.node.childForFieldName("name")?.startIndex === trait.range.start.index
  );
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
  const location = await resolvePath(index, { mod, parsed, node: nominal }, segments, 0);
  if (!location || !NOMINAL_ITEMS[location.node.type]) return null;
  const name = location.node.childForFieldName("name");
  const parent = nominal.parent;
  if (
    nominal.type === "identifier" &&
    (parent?.type === "field_expression" || parent?.type === "let_declaration" || parent?.type === "call_expression")
  ) {
    if (location.node.type !== "struct_item") return null;
    const body = location.node.childForFieldName("body");
    if (parent.type === "call_expression" ? body?.type !== "ordered_field_declaration_list" : !!body) return null;
    const scope = getOrBuildScopeIndex(index, mod.file, parsed.source, parsed.sup, mod, parsed.tree);
    const binding = findClosestScopeBinding(scope, nominal.text, nominal, parsed.sup);
    if (binding && !binding.import && binding.node?.type !== "type_identifier") return null;
  }
  return location.mod.locals.find((def) => def.range.start.index === name?.startIndex) ?? null;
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
