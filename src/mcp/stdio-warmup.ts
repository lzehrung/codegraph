import fs from "node:fs";
import path from "node:path";

/** Where the search index is unless a setting or an enclosing project says otherwise. */
const DEFAULT_SEARCH_INDEX = ".codegraph/cache/index-v1/search-v1.sqlite";

const isSavedAt = (file: string) => !!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile();

/** Only a startup hint. Leave validation, migration and all writes to the owner. */
export async function needsStdioWarmup(options: Map<string, string[]>): Promise<boolean> {
  try {
    // path-identity: physical -- The shared owner resolves its cache from the physical project root.
    const root = fs.realpathSync.native(options.get("--root")?.at(-1) ?? ".");
    if ((options.get("--cache")?.at(-1) ?? "disk") !== "disk") return true;
    const cacheDir = options.get("--cache-dir")?.at(-1);
    // Every session starts here, so an indexed project loads nothing else.
    if (!cacheDir && isSavedAt(path.join(root, DEFAULT_SEARCH_INDEX))) return false;
    const [{ resolveQueryIndexPaths }, { loadCodegraphConfig }, { resolveCacheLocation }] = await Promise.all([
      import("../agent/query-index/paths.js"),
      import("../config.js"),
      import("../indexer/build-cache/location.js"),
    ]);
    const cacheLocation = (await loadCodegraphConfig(root)).cache?.location;
    const settings = { ...(cacheDir && { cacheDir }), ...(cacheLocation && { cacheLocation }) };
    return !isSavedAt(resolveQueryIndexPaths(resolveCacheLocation(root, settings, false).path).sidecar);
  } catch {
    return false; // The first tool reports a configuration or access error through the normal path.
  }
}
