import type { ModuleIndex } from "./types.js";

/** Each expanded copy's source: the module as extracted, before a star import added a binding to it. */
const unexpandedSources = new WeakMap<ModuleIndex, ModuleIndex>();

/** The module `mod` was expanded from, or `mod` itself when it holds only the bindings extraction produced. */
export function unexpandedModule(mod: ModuleIndex): ModuleIndex {
  return unexpandedSources.get(mod) ?? mod;
}

export function setUnexpandedModule(copy: ModuleIndex, source: ModuleIndex): void {
  unexpandedSources.set(copy, source);
}
