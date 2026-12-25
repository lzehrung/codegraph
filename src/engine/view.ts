/**
 * Connects a project index with the generation it was built from.
 *
 * The connection is a weak map on purpose. A caller that copies or filters an index gets an object the engine knows
 * nothing about, and the TypeScript engine answers from the maps that the caller made. The same holds for an index whose
 * modules somebody exchanged: the engine answers for the index as it was published, or not at all.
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

/** With the modules of the index when it was published, those of the other engine included. */
const views = new WeakMap<ProjectIndex, { view: EngineView; modules: readonly ModuleIndex[] }>();

export function attachEngineView(index: ProjectIndex, view: EngineView): void {
  views.set(index, { view, modules: [...index.byFile.values()] });
}

/** The view of an index that still holds the modules it was published with. */
export function engineViewOf(index: ProjectIndex): EngineView | undefined {
  const attached = views.get(index);
  if (!attached || index.byFile.size !== attached.modules.length) return undefined;
  let at = 0;
  // Every question comes here, so this compares objects in their order instead of looking up each path.
  for (const module of index.byFile.values()) if (module !== attached.modules[at++]) return undefined;
  return attached.view;
}

/** A file of an index that the engine answers for. */
export type EngineFile = { view: EngineView; number: number; module: ModuleIndex };

export function engineFileOf(index: ProjectIndex, file: string): EngineFile | undefined {
  const number = views.get(index)?.view.numbers.get(fileIdentityKey(file));
  // `engineViewOf` walks every module, which only a question about a file of the engine has to pay.
  const view = number === undefined ? undefined : engineViewOf(index);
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

export function declarationAt(view: EngineView, file: number, decl: number): SymbolDef | undefined {
  return view.files.get(file)?.declarations[decl];
}
