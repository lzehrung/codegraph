import { dependencyFamilyOfLanguage } from "../languages/families.js";
import type { BuildOptions, BuildReport, EngineBuildReport } from "../indexer/types.js";
import { supportForFileWithoutHeaderSample } from "../languages.js";
import { logWithLevel, shouldLog } from "../logging.js";
import { getLanguageById } from "../languages/registry.js";
import { getCurrentNativeBindingOrigin, loadBinding } from "../native/runtime.js";
import { engineChoice } from "./choice.js";
import type { EngineBinding } from "./contracts.js";

/** The version of the column layouts that `modules.ts`, `graph.ts` and `navigation.ts` read. */
const ENGINE_LAYOUT = 33;

/** The Rust engine with the files of one project that it indexes. */
export type EngineSelection = {
  engine: EngineBinding;
  /** The language ids of the owned files, by their listed spelling. */
  languages: ReadonlyMap<string, string>;
  /** The families owned together; the engine reports them only after building them. */
  families: readonly string[];
};

// Ask the loaded binary, not the binary currently on disk. One empty generation per binding is enough.
const addonDigests = new WeakMap<EngineBinding["EngineGeneration"], string>();

export function loadedEngineAddon(): EngineBuildReport["addon"] {
  const state = loadBinding();
  if (!state.loaded) return undefined;
  const { EngineGeneration, engineLayout } = state.binding;
  if (!EngineGeneration || engineLayout?.() !== ENGINE_LAYOUT) return undefined;
  let digest = addonDigests.get(EngineGeneration);
  if (digest === undefined) {
    digest = EngineGeneration.empty(".", false).builtFrom();
    addonDigests.set(EngineGeneration, digest);
  }
  return { layout: ENGINE_LAYOUT, digest };
}

/** The Rust engine of the loaded addon, or undefined without a loaded addon or one with the engine of this version. */
function loadedEngine(): EngineBinding | undefined {
  const state = loadBinding();
  if (!state.loaded) return undefined;
  const { EngineGeneration, engineEdgeLabels, engineLayout } = state.binding;
  if (!EngineGeneration || !engineEdgeLabels || engineLayout?.() !== ENGINE_LAYOUT) return undefined;
  return { EngineGeneration, engineEdgeLabels, engineLayout };
}

/** The languages that have no rules outside of the Rust engine. */
const ONLY_IN_RUST = "C, C++, C#, Go, Java, JavaScript, Kotlin, Python, Ruby, Rust, Terraform, TypeScript and Zig";

/** The same for files that nothing else can read. */
function requiredEngine(): EngineBinding | undefined {
  const engine = loadedEngine();
  if (engine || !loadBinding().loaded) return engine;
  throw new Error(
    `The installed native addon does not match this version of Codegraph, which reads ${ONLY_IN_RUST} with it. ` +
      "Reinstall @lzehrung/codegraph.",
  );
}

/** Whether only the Rust engine reads a language. */
export function isOnlyInRust(language: string): boolean {
  const definition = getLanguageById(language);
  return !!definition?.rustEngineManifests && !definition.hasOlderRules;
}

/** The Rust engine for a text of a language that has no other rules, or undefined for any other language. */
export function engineOfText(language: string): EngineBinding | undefined {
  return isOnlyInRust(language) ? requiredEngine() : undefined;
}

let hasExplained = false;

/** `CODEGRAPH_ENGINE=typescript` once brought back older rules for every language. */
function explainChoice(logLevel: BuildOptions["logLevel"]): void {
  if (hasExplained || !shouldLog(logLevel, "warn")) return;
  hasExplained = true;
  const text =
    `CODEGRAPH_ENGINE=typescript no longer changes how Codegraph reads ${ONLY_IN_RUST}. ` +
    "The older rules for these languages are gone.";
  logWithLevel(logLevel, "warn", text);
}

let hasWarnedOfOlderRules = false;

/** Without a matching engine the older rules answer for their languages, which nothing else would show. */
function warnOfOlderRules(languages: ReadonlySet<string>, logLevel: BuildOptions["logLevel"]): void {
  if (hasWarnedOfOlderRules || !shouldLog(logLevel, "warn")) return;
  hasWarnedOfOlderRules = true;
  const text =
    "The native addon of Codegraph is missing or does not match this version, so older rules read these files and can " +
    `answer differently: ${[...languages].sort().join(", ")}. Reinstall @lzehrung/codegraph, then run \`codegraph doctor\`.`;
  logWithLevel(logLevel, "warn", text);
}

/** Divides a project between the engines, or returns undefined when the TypeScript engine indexes all of it. */
export function selectEngine(
  files: readonly string[],
  opts: BuildOptions | undefined,
  report?: BuildReport,
): EngineSelection | undefined {
  const choice = engineChoice();
  const languages = new Map<string, string>();
  const found = new Map<string, { files: number; isPorted: boolean; isOwned: boolean }>();
  let isRequired = false;
  const withOlderRules = new Set<string>();
  for (const file of files) {
    const support = supportForFileWithoutHeaderSample(file, opts?.languageExtensions);
    if (!support) continue;
    const family = dependencyFamilyOfLanguage(support.id);
    const isPorted = !!support.rustEngineManifests || choice.trials.has(family);
    const isAlone = isPorted && isOnlyInRust(support.id);
    const isOwned = isAlone || (isPorted && choice.isRust);
    found.set(family, { files: (found.get(family)?.files ?? 0) + 1, isPorted, isOwned });
    if (isOwned) languages.set(file, support.id);
    isRequired ||= isAlone;
    if (isOwned && !isAlone) withOlderRules.add(support.id);
  }
  if (isRequired && !choice.isRust) explainChoice(opts?.logLevel);
  // Only a project with files for the engine needs the addon. A warm index of other languages is read without it.
  const isWanted = isRequired || (choice.isByHand && choice.isRust);
  const findEngine = isWanted ? requiredEngine : loadedEngine;
  const engine = languages.size ? findEngine() : undefined;
  if (withOlderRules.size && !engine) warnOfOlderRules(withOlderRules, opts?.logLevel);
  const rustFamilies: string[] = [];
  if (report) {
    const addon = getCurrentNativeBindingOrigin() && loadedEngineAddon();
    const families: EngineBuildReport["families"] = Object.fromEntries(
      Array.from(found, ([family, { files, isPorted, isOwned }]) => {
        let reason: NonNullable<EngineBuildReport["families"][string]["fallback"]>["reason"] | undefined;
        if (!isPorted && choice.isRust) reason = "unported-family";
        else if (isOwned && !engine) reason = "addon-unavailable";
        if (isOwned && engine) rustFamilies.push(family);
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
