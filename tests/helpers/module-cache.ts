import { loadModuleFromCache, writeModulesToCache } from "../../src/indexer/build-cache/module-cache.js";
import type { BuildOptions, ModuleIndex } from "../../src/indexer/types.js";

/** One module cache read, as a build makes it, returning only the module. */
export function tryLoadFromCache(...args: Parameters<typeof loadModuleFromCache>): ModuleIndex | null {
  return loadModuleFromCache(...args).mod;
}

/** Writes one module row. */
export function writeToCache(
  projectRoot: string,
  file: string,
  sig: string,
  mod: ModuleIndex,
  opts?: BuildOptions,
): void {
  writeModulesToCache(projectRoot, [{ file, sig, mod }], opts);
}
