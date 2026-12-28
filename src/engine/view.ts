/**
 * Connects a project index with the generation it was built from.
 *
 * The connection is a weak map on purpose. A caller that copies or filters an index gets an object the engine knows
 * nothing about, and the TypeScript engine answers from the maps that the caller made. The same holds for an index whose
 * modules somebody exchanged: the engine answers for the index as it was published, or not at all.
 */
import type { ModuleIndex, ProjectIndex, SymbolDef } from "../indexer/types.js";
import type { FileId } from "../types.js";
import { fileIdentityKey } from "../util/paths.js";
import type { EngineBinding, EngineGeneration } from "./contracts.js";
import type { EngineDeclarations, EngineModule } from "./modules.js";

export type EngineView = {
  binding: EngineBinding;
  generation: EngineGeneration;
  /** The owned files by engine number. */
  files: ReadonlyMap<number, EngineModule>;
  /** The engine numbers of the owned files by file key. */
  numbers: ReadonlyMap<string, number>;
  /** The declarations of an owned file, which the first question about them decodes. */
  declarationsOf(file: number): EngineDeclarations;
};

/** The newest finished state of one owner, such as an agent session. It lives as long as the owner keeps it. */
export type EngineHistory = { newest: EngineView | undefined };

type ModuleMap = ProjectIndex["byFile"];

type AttachedView = {
  view: EngineView;
  /** The modules of the index when it was published, those of the other engine included. */
  modules: readonly ModuleIndex[];
  /** The map that was last seen to hold them, and how often somebody had changed it by then. */
  seen: { map: ModuleMap; edits: number };
};

const views = new WeakMap<ProjectIndex, AttachedView>();

/** How often somebody changed the map of a published index. */
const editsOf = new WeakMap<ModuleMap, { count: number }>();

/** Counts the changes of a map from here on, so that a question need not look at every module to know of one. */
function countEdits(map: ModuleMap): void {
  if (editsOf.has(map)) return;
  const edits = { count: 0 };
  editsOf.set(map, edits);
  const counted = {
    set: (file: FileId, module: ModuleIndex): ModuleMap => {
      edits.count += 1;
      return Map.prototype.set.call(map, file, module);
    },
    delete: (file: FileId): boolean => {
      edits.count += 1;
      return Map.prototype.delete.call(map, file);
    },
    clear: (): void => {
      edits.count += 1;
      Map.prototype.clear.call(map);
    },
  };
  for (const [name, value] of Object.entries(counted)) {
    Object.defineProperty(map, name, { value, configurable: true, writable: true });
  }
}

export function attachEngineView(index: ProjectIndex, view: EngineView): void {
  const map = index.byFile;
  countEdits(map);
  views.set(index, { view, modules: [...map.values()], seen: { map, edits: editsOf.get(map)!.count } });
}

/** The view of an index that still holds the modules it was published with. */
export function engineViewOf(index: ProjectIndex): EngineView | undefined {
  const attached = views.get(index);
  if (!attached) return undefined;
  const map = index.byFile;
  const edits = editsOf.get(map)?.count;
  const { view, modules, seen } = attached;
  if (map.size !== modules.length) return undefined;
  if (map === seen.map && edits === seen.edits) return view;
  let at = 0;
  for (const module of map.values()) if (module !== modules[at++]) return undefined;
  if (edits !== undefined) attached.seen = { map, edits };
  return view;
}

/** So long nobody asks before the engine closes the files that questions have opened. */
const QUIET_MS = 10_000;

const closers = new WeakMap<EngineGeneration, NodeJS.Timeout>();

/** The generation, for a question that opens files. They stay open for the next one until it has been quiet for a while. */
export function askEngine(generation: EngineGeneration): EngineGeneration {
  const closer = closers.get(generation);
  if (closer) {
    closer.refresh();
    return generation;
  }
  // Neither the state nor the process stays because of open files.
  const asked = new WeakRef(generation);
  closers.set(generation, setTimeout(() => asked.deref()?.close(), QUIET_MS).unref());
  return generation;
}

/** A file of an index that the engine answers for. */
export type EngineFile = { view: EngineView; number: number; module: ModuleIndex };

export function engineFileOf(index: ProjectIndex, file: string): EngineFile | undefined {
  const view = engineViewOf(index);
  const number = view?.numbers.get(fileIdentityKey(file));
  if (!view || number === undefined) return undefined;
  return { view, number, module: view.files.get(number)!.module };
}

/**
 * Whether `source` is the text that the engine's positions in a file belong to, or undefined for a file that the engine
 * does not own. A query that reads the file again must not join them with another text.
 */
export function engineHoldsSource(index: ProjectIndex, file: string, source: string): boolean | undefined {
  const attached = views.get(index);
  const number = attached?.view.numbers.get(fileIdentityKey(file));
  return number === undefined ? undefined : attached!.view.generation.holds(number, source);
}

/** The index gives a file without code, such as JSON, one value, which it exports by default. */
export function dataIn(index: ProjectIndex, file: FileId): SymbolDef | undefined {
  const { exports = [] } = index.byFile.get(fileIdentityKey(file)) ?? {};
  const value = exports.find((entry) => entry.type === "local" && entry.exportedAs === "default");
  return value?.type === "local" ? value.target : undefined;
}

export function declarationAt(view: EngineView, file: number, decl: number): SymbolDef | undefined {
  return view.files.has(file) ? view.declarationsOf(file).at(decl) : undefined;
}
