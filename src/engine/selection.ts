import { dependencyFamilyOfLanguage } from "../indexer/dependency-recorder.js";
import type { BuildOptions, BuildReport } from "../indexer/types.js";
import { supportForFileWithoutHeaderSample } from "../languages.js";
import { loadBinding } from "../native/runtime.js";
import type { EngineBinding } from "./contracts.js";

/** The version of the column layouts that `modules.ts`, `graph.ts` and `navigation.ts` read. */
const ENGINE_LAYOUT = 9;

/** The Rust engine with the files of one project that it indexes. */
export type EngineSelection = {
  engine: EngineBinding;
  /** The language ids of the owned files, by their listed spelling. */
  languages: ReadonlyMap<string, string>;
  /** The families owned together; the engine reports them only after building them. */
  families: readonly string[];
};

/** @internal Evidence from index routing, not the parser backend. */
export type EngineBuildReport = {
  addon?: { layout: number; digest: string };
  families: Record<
    string,
    {
      engine: "rust" | "typescript";
      files: number;
      fallback?: {
        files: number;
        reason: "unported-family" | "shared-family" | "resolver-options" | "addon-unavailable";
      };
    }
  >;
};

// Ask the loaded binary, not the binary currently on disk. One empty generation per binding is enough.
const addonDigests = new WeakMap<EngineBinding["EngineGeneration"], string>();

export function loadedEngineAddon(): EngineBuildReport["addon"] {
  const state = loadBinding();
  if (!state.loaded) return undefined;
  const { EngineGeneration, engineLayout } = state.binding;
  if (!EngineGeneration || !engineLayout) return undefined;
  let digest = addonDigests.get(EngineGeneration);
  if (digest === undefined) {
    digest = EngineGeneration.empty(".", false).builtFrom();
    addonDigests.set(EngineGeneration, digest);
  }
  return { layout: engineLayout(), digest };
}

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
export function selectEngine(
  files: readonly string[],
  opts: BuildOptions | undefined,
  report?: BuildReport,
): EngineSelection | undefined {
  const requested = rustEngineSelected();
  const engine = selectedEngine();
  const redirects = redirectsImports(opts);
  const languages = new Map<string, string>();
  const ownedFamilies = new Map<string, { files: number; eligible: number }>();
  for (const file of files) {
    const support = supportForFileWithoutHeaderSample(file, opts?.languageExtensions);
    if (!support) continue;
    const family = dependencyFamilyOfLanguage(support.id);
    let counts = ownedFamilies.get(family);
    if (!counts) ownedFamilies.set(family, (counts = { files: 0, eligible: 0 }));
    counts.files++;
    if (!support.rustEngineManifests) continue;
    counts.eligible++;
    if (engine && !redirects) languages.set(file, support.id);
  }
  for (const [file, id] of languages) {
    const counts = ownedFamilies.get(dependencyFamilyOfLanguage(id))!;
    if (counts.files !== counts.eligible) languages.delete(file);
  }
  const rustFamilies: string[] = [];
  if (report) {
    const addon = loadedEngineAddon();
    const families: EngineBuildReport["families"] = Object.fromEntries(
      Array.from(ownedFamilies, ([family, { files, eligible }]) => {
        let reason: NonNullable<EngineBuildReport["families"][string]["fallback"]>["reason"] | undefined;
        if (requested) {
          if (!eligible) reason = "unported-family";
          else if (eligible !== files) reason = "shared-family";
          else if (redirects) reason = "resolver-options";
          else if (!engine) reason = "addon-unavailable";
        }
        if (!reason && requested) rustFamilies.push(family);
        return [
          family,
          {
            engine: "typescript",
            files,
            ...(reason ? { fallback: { reason, files } } : {}),
          },
        ];
      }),
    );
    report.engine = { families, ...(addon ? { addon } : {}) };
  }
  return engine && languages.size ? { engine, languages, families: rustFamilies } : undefined;
}

/** Options that lead imports to other files, which only the TypeScript engine follows. */
function redirectsImports(opts: BuildOptions | undefined): boolean {
  const graph = opts?.graph;
  return !!graph?.resolveNodeModules || !!graph?.dynamicImportHeuristics || !!graph?.resolutionHints?.length;
}
