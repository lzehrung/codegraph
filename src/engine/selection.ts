import { supportForFileWithoutHeaderSample, type LanguageExtensionMap } from "../languages.js";
import { loadBinding } from "../native/runtime.js";
import type { EngineBinding } from "./contracts.js";

/** The languages the Rust engine can own. */
const ENGINE_LANGUAGES: ReadonlySet<string> = new Set(["go"]);

/** Whether the Rust engine is selected. The switch is internal, off by default, and read only here. */
export function rustEngineSelected(): boolean {
  return process.env.CODEGRAPH_ENGINE === "rust";
}

/** The Rust engine when it is selected, or undefined for the TypeScript engine. */
export function selectedEngine(): EngineBinding | undefined {
  if (!rustEngineSelected()) return undefined;
  const state = loadBinding();
  if (!state.loaded) return undefined;
  const { EngineProject, engineEdgeLabels } = state.binding;
  if (!EngineProject || !engineEdgeLabels) throw new Error("This native addon has no Rust engine.");
  return { EngineProject, engineEdgeLabels };
}

/** The language id of a file that the selected engine indexes. */
export function engineLanguageOf(file: string, extensions: LanguageExtensionMap | undefined): string | undefined {
  const id = supportForFileWithoutHeaderSample(file, extensions)?.id;
  return id !== undefined && ENGINE_LANGUAGES.has(id) ? id : undefined;
}
