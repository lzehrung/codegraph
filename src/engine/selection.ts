import type { BuildOptions } from "../indexer/types.js";
import { supportForFileWithoutHeaderSample } from "../languages.js";
import { isJsTsLanguage } from "../languages/js-family.js";
import { loadBinding } from "../native/runtime.js";
import type { EngineBinding } from "./contracts.js";

/** The version of the column layouts that `modules.ts`, `graph.ts` and `navigation.ts` read. */
const ENGINE_LAYOUT = 2;

/** The languages the Rust engine can own: Go, and the family of JavaScript and TypeScript. */
const ENGINE_LANGUAGES: ReadonlySet<string> = new Set(["go", "js", "ts", "tsx"]);

/** Languages whose files hold scripts of the JavaScript family, which the Rust engine does not read yet. */
const SCRIPT_HOLDERS: ReadonlySet<string> = new Set(["astro", "svelte", "vue"]);

/** The Rust engine with the files of one project that it indexes. */
export type EngineSelection = {
  engine: EngineBinding;
  /** The language ids of the owned files, by their listed spelling. */
  languages: ReadonlyMap<string, string>;
};

/** Whether the Rust engine is selected. The switch is internal, off by default, and read only here. */
export function rustEngineSelected(): boolean {
  return process.env.CODEGRAPH_ENGINE === "rust";
}

function selectedEngine(): EngineBinding | undefined {
  if (!rustEngineSelected()) return undefined;
  const state = loadBinding();
  if (!state.loaded) return undefined;
  const { EngineGeneration, engineEdgeLabels, engineLayout } = state.binding;
  if (!EngineGeneration || !engineEdgeLabels || engineLayout?.() !== ENGINE_LAYOUT) {
    throw new Error("This native addon does not contain the Rust engine that this version of Codegraph reads.");
  }
  return { EngineGeneration, engineEdgeLabels, engineLayout };
}

/**
 * Divides a project between the engines, or returns undefined when the TypeScript engine indexes all of it.
 *
 * The files of one family name each other's declarations. An engine that sees only some of them would call a list of
 * uses complete although a component uses the name too, so a family goes to one engine as a whole.
 */
export function selectEngine(files: readonly string[], opts: BuildOptions | undefined): EngineSelection | undefined {
  const engine = selectedEngine();
  if (!engine || redirectsImports(opts)) return undefined;
  const languages = new Map<string, string>();
  let hasScriptHolder = false;
  for (const file of files) {
    const id = supportForFileWithoutHeaderSample(file, opts?.languageExtensions)?.id;
    if (id === undefined) continue;
    hasScriptHolder ||= SCRIPT_HOLDERS.has(id);
    // path-identity: spelling -- The map answers for the spellings of this one listing.
    if (ENGINE_LANGUAGES.has(id)) languages.set(file, id);
  }
  if (hasScriptHolder) {
    // path-identity: spelling -- The entries come from the map itself.
    for (const [file, id] of languages) if (isJsTsLanguage(id)) languages.delete(file);
  }
  return languages.size ? { engine, languages } : undefined;
}

/** Options that lead imports to other files, which only the TypeScript engine follows. */
function redirectsImports(opts: BuildOptions | undefined): boolean {
  const graph = opts?.graph;
  return !!graph?.resolveNodeModules || !!graph?.dynamicImportHeuristics || !!graph?.resolutionHints?.length;
}
