/**
 * Connects a project index with the generation it was built from.
 *
 * The connection is a weak map on purpose. A caller that copies, filters or edits an index gets an object the engine
 * knows nothing about, and the TypeScript engine answers from the maps that the caller made.
 */
import type { ModuleIndex, ProjectIndex, SymbolDef } from "../indexer/types.js";
import { fileIdentityKey } from "../util/paths.js";
import type { EngineBinding, EngineGeneration } from "./contracts.js";
import type { EngineModule } from "./modules.js";

export type EngineView = {
  binding: EngineBinding;
  generation: EngineGeneration;
  /** The owned files by engine number. */
  files: ReadonlyMap<number, EngineModule>;
  /** The engine numbers of the owned files by file key. */
  numbers: ReadonlyMap<string, number>;
};

const views = new WeakMap<ProjectIndex, EngineView>();

export function attachEngineView(index: ProjectIndex, view: EngineView): void {
  views.set(index, view);
}

export function engineViewOf(index: ProjectIndex): EngineView | undefined {
  return views.get(index);
}

/** A file of `index` that the engine answers for, as long as the index still holds the module the engine made. */
export type EngineFile = { view: EngineView; number: number; module: ModuleIndex };

export function engineFileOf(index: ProjectIndex, file: string): EngineFile | undefined {
  const view = views.get(index);
  if (!view) return undefined;
  const key = fileIdentityKey(file);
  const number = view.numbers.get(key);
  if (number === undefined) return undefined;
  const module = view.files.get(number)?.module;
  return module && index.byFile.get(key) === module ? { view, number, module } : undefined;
}

export function declarationAt(view: EngineView, file: number, decl: number): SymbolDef | undefined {
  return view.files.get(file)?.declarations[decl];
}
