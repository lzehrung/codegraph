import { readFile } from "node:fs/promises";
import fs from "node:fs";
import type { ModuleIndex, ProjectIndex, SymbolDef } from "../../../src/indexer/types.js";

// (A1) a Map field hung on the index object (the way index.exportCache is)
export function fieldOnIndex(
  index: ProjectIndex & { nameCache?: Map<string, SymbolDef[]> },
  name: string,
): SymbolDef[] | undefined {
  index.nameCache ??= new Map();
  const hit = index.nameCache.get(name);
  if (hit) return hit;
  const built: SymbolDef[] = [];
  for (const mod of index.modules.values()) built.push(...mod.locals.filter((l) => l.localName === name));
  index.nameCache.set(name, built);
  return built;
}

// (A2) a WeakMap field hung on the index
export function weakFieldOnIndex(
  index: ProjectIndex & { lookups?: WeakMap<ModuleIndex, string[]> },
  mod: ModuleIndex,
): string[] {
  index.lookups ??= new WeakMap();
  let hit = index.lookups.get(mod);
  if (!hit) {
    hit = [...index.byFile.keys()].filter((key) => key.startsWith(mod.file));
    index.lookups.set(mod, hit);
  }
  return hit;
}

// (B1) module-level strong Map keyed by index
const strongCache = new Map<ProjectIndex, Map<string, string>>();
export function strongKeyed(index: ProjectIndex, key: string): string {
  let inner = strongCache.get(index);
  if (!inner) {
    inner = new Map();
    strongCache.set(index, inner);
  }
  return inner.get(key) ?? "";
}

// (B2) WeakMap declared with a type annotation, constructed without type arguments
const annotated: WeakMap<ProjectIndex, string[]> = new WeakMap();
export function annotatedKeyed(index: ProjectIndex): string[] {
  return annotated.get(index) ?? [];
}

// (B3) WeakMap keyed by the module table object
const byTable = new WeakMap<ProjectIndex["byFile"], Set<string>>();
export function tableKeyed(index: ProjectIndex): Set<string> {
  let set = byTable.get(index.byFile);
  if (!set) {
    set = new Set(Array.from(index.byFile).map(([key]) => key));
    byTable.set(index.byFile, set);
  }
  return set;
}

// (B4) a module-level cache keyed by the project root string
const byRoot = new Map<string, Set<string>>();
export function rootKeyed(index: ProjectIndex): Set<string> {
  const root = index.projectRoot ?? "";
  let set = byRoot.get(root);
  if (!set) {
    set = new Set();
    for (const [key] of index.byFile) set.add(key);
    byRoot.set(root, set);
  }
  return set;
}

// (C1) a single-slot memo object
const memo: { index?: ProjectIndex; names?: Set<string> } = {};
export function singleSlot(index: ProjectIndex): Set<string> {
  if (memo.index === index && memo.names) return memo.names;
  const names = new Set<string>();
  const table = index.byFile;
  for (const mod of table.values()) for (const local of mod.locals) names.add(local.localName);
  memo.index = index;
  memo.names = names;
  return names;
}

// (C2) destructured byFile and a local alias scan
export function aliasScan(index: ProjectIndex): number {
  const { byFile } = index;
  let count = 0;
  for (const mod of byFile.values()) count += mod.locals.length;
  return count;
}

// (C3) a closure-based memo helper with another name
function memoByIndex<T>(build: (index: ProjectIndex) => T): (index: ProjectIndex) => T {
  const cache = new WeakMap<object, T>();
  return (index) => {
    let value = cache.get(index.byFile);
    if (value === undefined) {
      value = build(index);
      cache.set(index.byFile, value);
    }
    return value;
  };
}
export const allNames = memoByIndex((index) => [...index.byFile.keys()]);

// (D1) disk reads
export async function diskReads(file: string): Promise<string> {
  const a = await readFile(file, "utf8");
  const b = await fs.promises.readFile(file, "utf8");
  return a + b;
}

// (D2) the file graph through another binding
export function fileGraphThroughAlias(idx: ProjectIndex): number {
  const { graph } = idx;
  return graph.edges.length;
}
export function fileGraphOther(idx: ProjectIndex): number {
  return idx.graph.edges.length;
}
