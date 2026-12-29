import { defNodeId } from "../graphs/symbol-graph.js";
import { isDeclaredSymbol } from "../indexer/declarations.js";
import { moduleLocalDefinitionsNamed } from "../indexer/navigation-resolve.js";
import { findLocalSymbolDefinitions } from "../indexer/symbols.js";
import type { ModuleIndex, SymbolDef } from "../indexer/types.js";
import { fileIdentityKey } from "../util/paths.js";
import type { AgentProjectSnapshot } from "./session.js";

/**
 * The definition with this node id, read from the one file that the id names. A node that declares nothing, such as an
 * import, has none.
 */
export function definitionWithId({ index }: AgentProjectSnapshot, id: string): SymbolDef | undefined {
  const end = id.lastIndexOf("::");
  // A path and a name can hold the separator as well.
  for (let at = id.indexOf("::"); at >= 0 && at < end; at = id.indexOf("::", at + 2)) {
    const file = id.slice(0, at);
    const name = id.slice(at + 2, end);
    const definition =
      moduleLocalDefinitionsNamed(index, file, name).findLast((def) => defNodeId(def) === id) ??
      findLocalSymbolDefinitions(index, file, name).findLast((def) => defNodeId(def) === id);
    if (definition) return definition;
  }
  return undefined;
}

/**
 * The definition of a graph node that names a symbol. A Swift extension header is a graph node, since it owns the
 * extension's members, but it declares no type, so no handle, name, or listing may resolve to it.
 */
export function declaredSymbolDef(snapshot: AgentProjectSnapshot, id: string): SymbolDef | undefined {
  const def = definitionWithId(snapshot, id);
  return def && isDeclaredSymbol(def) ? def : undefined;
}

/** The node ids of the declarations that a module exports itself. */
export function localExportIds({ exports }: ModuleIndex): Set<string> {
  return new Set(exports.flatMap((entry) => (entry.type === "local" ? defNodeId(entry.target) : [])));
}

export type SymbolDefEntry = {
  id: string;
  def: SymbolDef;
};

/**
 * The declared symbols of one project file in the order of its declarations. Of several with one id the last counts. A
 * hidden extension header owner is left out: a handle to it would let a rename edit the header alone.
 */
export function symbolDefsInFile({ index }: AgentProjectSnapshot, file: string): readonly SymbolDefEntry[] {
  const locals = index.byFile.get(fileIdentityKey(file))?.locals ?? [];
  const defs = new Map(locals.map((def) => [defNodeId(def), def]));
  return [...defs].flatMap(([id, def]) => (isDeclaredSymbol(def) ? { id, def } : []));
}
