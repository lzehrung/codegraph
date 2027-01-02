/** Components for the Rust engine, which reads their scripts: what the markup and the styles around one say about it. */
import path from "node:path";
import { deduplicateEdges, resolveSpecifierEdges } from "../graph-edge-collector.js";
import type { GraphBuildOptions } from "../graphs/types.js";
import { collectModuleSpecifiersFromSource } from "../graphs/specifiers.js";
import { specifierExtractionPolicyFor } from "../graphs/specifiers/language-specifiers.js";
import { BARE, KEY, MEMBER, SET, templateUses } from "../indexer/text-uses.js";
import type { BuildOptions } from "../indexer/types.js";
import { supportById } from "../languages.js";
import { prepareSFCSourceInput } from "../languages/file-prep.js";
import { sfcFrameworkForLanguage } from "../languages/sfc.js";
import { findSqlNames } from "../languages/sql/found-names.js";
import { probeKind } from "../util/fs-probe-cache.js";
import { normalizePath } from "../util/paths.js";
import { specifierTargetPolicyFor } from "../util/resolution/language-specifiers.js";
import {
  extractDynamicImportSpecifiers,
  stripSpecifierFragmentAndQuery,
  type ModuleSpecifier,
} from "../util/specifiers.js";
import type { WorkspaceConfig } from "../util/workspace.js";
import type { Edge } from "../types.js";
import type { EngineScript, EngineUpdate } from "./contracts.js";
import type { EngineModule } from "./modules.js";

/** The name of a tag, or any other name. */
const NAMES = /(?<=<\/?)\p{ID_Start}[\p{ID_Continue}-]*|(?<![\p{ID_Continue}$])[\p{ID_Start}$_][\p{ID_Continue}$]*/gu;

/** `$count` reads the store that the script has as `count` in Svelte. */
const STORE = /(?<=(?<![\p{ID_Continue}$])\$)[\p{ID_Start}_][\p{ID_Continue}$]*/gu;

/** In Vue, `v-focus` uses the variable `vFocus`, and `card-title` sets the property `cardTitle`. */
const HYPHENATED = /(?<=[\s:@])\p{ID_Start}\p{ID_Continue}*-[\p{ID_Continue}-]+/gu;

/** What else a name can be, as `EngineScript.places` says it. */
const UNKNOWN = 0;
const STORED = BARE | 4;
const OWN_KEY = 32;

/** The files that the blocks of a component name, by the language of the block, and whether nobody could read a block. */
type Leads = { script: string; specifiers: [language: string, found: ModuleSpecifier[]][]; isDegraded: boolean };

/**
 * What of a text is script, if its language is one of components. With a `guessesFrom`, the root of the project, the note
 * also has the files that static loader calls name, in any language that has a heuristic for them.
 */
export function scriptOf(
  { file, language }: { file: string; language: string },
  source: string,
  guessesFrom?: string,
): EngineScript | undefined {
  const guess = (id: string, text: string): ModuleSpecifier[] =>
    guessesFrom === undefined ? [] : extractDynamicImportSpecifiers(id, text, file, guessesFrom);
  const framework = sfcFrameworkForLanguage(language);
  if (!framework) {
    const found = guess(language, source);
    // The language reader resolves modules, not assets such as url(...) or @value.
    const policy = specifierExtractionPolicyFor(language).collect;
    if (policy?.resolutionKind === "stylesheet")
      policy.appendSpecifiers?.(supportById(language)!, source, { file }, found);
    if (!found.length) return undefined;
    const leads: Leads = { script: language, specifiers: [[language, found]], isDegraded: false };
    return { language, text: source, names: [], places: new Uint32Array(2), note: JSON.stringify(leads) };
  }
  const {
    source: text,
    sup,
    embeddedBlocks = [],
    instance,
    unclosedAt = source.length,
  } = prepareSFCSourceInput(source, framework);
  const names: string[] = [];
  const places = [instance?.startOffset ?? 0, instance?.endOffset ?? 0];
  const add = (name: string, start: number, length: number, roles: number): void => {
    names.push(name);
    places.push(start, start + length, roles);
  };
  const join = (name: string): string => name.replace(/-+(.?)/gu, (_, first: string) => first.toUpperCase());
  const isSvelte = framework === "svelte";
  for (const use of templateUses(embeddedBlocks, NAMES)) {
    const { text: name, start, isTag } = use;
    let { roles } = use;
    // `<label>` is an element of the page, unless the script calls a component like that.
    if (isTag && /^[\p{Ll}\d]+$/u.test(name)) roles |= OWN_KEY;
    // The markup of Vue reads the properties of its component by their bare names.
    else if (!isSvelte && roles !== MEMBER) roles = (roles & ~SET) | KEY;
    if (!roles) continue;
    // `<my-card>` can stand for `MyCard` and `myCard`.
    const joined = isTag ? join(name) : name;
    add(joined, start, name.length, roles);
    if (isTag && /^\p{Ll}/u.test(joined)) add(joined[0]!.toUpperCase() + joined.slice(1), start, name.length, roles);
  }
  for (const { text: name, start, roles } of templateUses(embeddedBlocks, isSvelte ? STORE : HYPHENATED)) {
    let role = name.startsWith("v-") ? BARE : KEY;
    // `:card-title` alone also reads the variable `cardTitle`.
    if (source[start - 1] === ":") role |= roles & BARE;
    add(join(name), start, name.length, isSvelte ? STORED : role);
  }
  for (const { 0: name, index } of isSvelte ? text.matchAll(STORE) : []) add(name, index, name.length, STORED);
  for (const { 0: name, index } of source.slice(unclosedAt).matchAll(NAMES)) {
    add(name, unclosedAt + index, name.length, UNKNOWN);
  }
  let isDegraded = false;
  const options = { file, onDegraded: () => (isDegraded = true) };
  const read = embeddedBlocks.map((block): Leads["specifiers"][number] => {
    return [block.sup.id, collectModuleSpecifiersFromSource(block.sup, block.source, options)];
  });
  read.push([sup.id, guess(sup.id, text)]);
  for (const block of embeddedBlocks) read.push([block.sup.id, guess(block.sup.id, block.source)]);
  const specifiers = read.filter(([, found]) => found.length);
  const leads: Leads = { script: sup.id, specifiers, isDegraded };
  const note = specifiers.length || isDegraded ? { note: JSON.stringify(leads) } : {};
  return { language: sup.id, text, names, places: Uint32Array.from(places), ...note };
}

/** What `finish` takes for each stale file beside its text. */
export function scriptsOf(
  update: EngineUpdate,
  files: readonly { file: string; language: string }[],
  texts: readonly (string | null)[],
  threads: number,
  guessesFrom?: string,
): (EngineScript | undefined)[] {
  // Only SQL has another reader.
  const taking = new Set(update.takesFound());
  const torn = new Set(
    taking.size
      ? update.torn(
          texts.map((text, at) => (taking.has(at) ? text : null)),
          threads,
        )
      : [],
  );
  return texts.map((text, at) => {
    if (text === null) return undefined;
    if (!torn.has(at)) return scriptOf(files[at]!, text, guessesFrom);
    const { names, places } = findSqlNames(text);
    return { language: "sql", text, names, places: Uint32Array.from([0, 0, ...places]) };
  });
}

/**
 * The edges that an earlier build stored for a file with the same text, whether nothing else has changed since either, and
 * whether the project has files that it had not.
 */
export type StoredEdges = { edges: readonly Edge[]; isCurrent: boolean; hasNewFiles: boolean };

/** What a project lists as soon as it is there, unlike an image. */
const LISTED_ASSET = /\.(?:css|scss|less)$/i;

/**
 * Those of them that still hold for what a stylesheet names, such as `url("./icon.svg")`. No other file comes before the
 * one at the written path, so a single look tells whether it is still there. A missing stylesheet can only be a new file
 * of the project. The rest has to be looked for again.
 */
async function edgesThatHold(
  file: string,
  specifiers: ReadonlySet<string>,
  { edges, isCurrent, hasNewFiles }: StoredEdges,
): Promise<Edge[]> {
  const own = edges.filter(({ raw }) => specifiers.has(raw));
  if (isCurrent) return own;
  const open = new Set<string>();
  await Promise.all(
    own.map(async ({ raw, to }) => {
      if (to.type === "external" && !hasNewFiles && LISTED_ASSET.test(raw)) return;
      const written = normalizePath(path.resolve(path.dirname(file), stripSpecifierFragmentAndQuery(raw)));
      const isThere = to.type === "file" && written === to.path && (await probeKind(written)) === "file";
      if (!isThere) open.add(raw);
    }),
  );
  return own.filter(({ raw }) => !open.has(raw));
}

/** Adds the files that `scriptOf` noted for a text. A guess counts only where the engine knows of no import. */
export async function addBlocks(
  row: EngineModule,
  projectRoot: string,
  workspace: WorkspaceConfig | undefined,
  opts: BuildOptions & GraphBuildOptions,
  stored?: StoredEdges,
): Promise<void> {
  const { module, edges, note } = row;
  if (!note) return;
  const { script, specifiers, isDegraded } = JSON.parse(note) as Leads;
  if (isDegraded) {
    module.parserDegraded = true;
    row.fallbackReason ??= "queryFailure";
  }
  const isGuess = ({ resolved }: { resolved?: Edge["resolved"] }): boolean => resolved === "heuristic";
  const written = new Set(edges.map(({ raw }) => raw));
  const sources = specifiers.flatMap(([language, found]) => {
    const block = { support: supportById(language)!, targetPolicy: specifierTargetPolicyFor(language) };
    const added = found.filter(
      (entry) =>
        entry.resolutionKind === "document" || !written.has(entry.spec) || (language !== script && !isGuess(entry)),
    );
    return added.map((entry) => ({ entry, ...block }));
  });
  // Where the blocks of a component lead also follows from other files.
  const isSheet = specifierExtractionPolicyFor(script).collect?.resolutionKind === "stylesheet";
  const order = new Map(sources.map(({ entry }, at) => [entry.spec, at]));
  const held = stored && isSheet ? await edgesThatHold(module.file, new Set(order.keys()), stored) : [];
  const known = new Set(held.map(({ raw }) => raw));
  const open = held.length && stored?.isCurrent ? [] : sources.filter(({ entry }) => !known.has(entry.spec));
  let found = open.length
    ? await resolveSpecifierEdges(module.file, projectRoot, workspace, opts, supportById(script)!, open, () => {})
    : [];
  if (held.length) {
    found = [...held, ...found];
    if (open.length) found.sort((one, other) => order.get(one.raw)! - order.get(other.raw)!);
    found = deduplicateEdges(found);
  }
  for (const edge of found) {
    const resolved = edge.to.type === "file" ? edge.to.path : { external: edge.to.name };
    if (!isGuess(edge)) module.imports.push({ kind: "star", from: edge.raw, resolved });
    edges.push(edge);
  }
}
