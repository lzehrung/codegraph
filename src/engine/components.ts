/** Components for the Rust engine, which reads their scripts: what the markup and the styles around one say about it. */
import { resolveSpecifierEdges } from "../graph-edge-collector.js";
import { collectModuleSpecifiersFromSource } from "../graphs/specifiers.js";
import { templateUses } from "../indexer/text-uses.js";
import type { BuildOptions } from "../indexer/types.js";
import { supportById } from "../languages.js";
import { prepareSFCSourceInput } from "../languages/file-prep.js";
import { sfcFrameworkForLanguage } from "../languages/sfc.js";
import { specifierTargetPolicyFor } from "../util/resolution/language-specifiers.js";
import type { ModuleSpecifier } from "../util/specifiers.js";
import type { WorkspaceConfig } from "../util/workspace.js";
import type { EngineScript } from "./contracts.js";
import type { EngineModule } from "./modules.js";

/** The name of a tag, or any other name. */
const NAMES = /(?<=<\/?)\p{ID_Start}[\p{ID_Continue}-]*|(?<![\p{ID_Continue}$])[\p{ID_Start}$_][\p{ID_Continue}$]*/gu;

/** `$count` reads the store that the script has as `count` in Svelte. */
const STORE = /(?<=(?<![\p{ID_Continue}$])\$)[\p{ID_Start}_][\p{ID_Continue}$]*/gu;

/** In Vue, `v-focus` uses the variable `vFocus`, and `card-title` sets the property `cardTitle`. */
const HYPHENATED = /(?<=[\s:@])\p{ID_Start}\p{ID_Continue}*-[\p{ID_Continue}-]+/gu;

/** What a name can be, as `EngineScript.places` says it. */
const UNKNOWN = 0;
const BARE = 1;
const MEMBER = 2;
const STORED = BARE | 4;
const KEY = 8;
const SET = 16;
const OWN_KEY = 32;

/** The files that the blocks of a component name, by the language of the block, and whether nobody could read a block. */
type Leads = { script: string; specifiers: [language: string, found: ModuleSpecifier[]][]; isDegraded: boolean };

/** What of a text is script, if its language is one of components. */
export function scriptOf(file: string, language: string, source: string): EngineScript | undefined {
  const framework = sfcFrameworkForLanguage(language);
  if (!framework) return undefined;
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
  for (const { text: name, start, ...use } of templateUses(embeddedBlocks, NAMES)) {
    const { isTag } = use;
    let roles = use.isRead ? BARE : 0;
    if (use.isMember) roles = MEMBER;
    else if (isSvelte && use.isSet) roles |= SET;
    // `<label>` is an element of the page, unless the script calls a component like that.
    else if (isTag && /^[\p{Ll}\d]+$/u.test(name)) roles |= OWN_KEY;
    // The markup of Vue reads the properties of its component by their bare names.
    else if (use.isKey || !isSvelte) roles |= KEY;
    if (!roles) continue;
    // `<my-card>` can stand for `MyCard` and `myCard`.
    const joined = isTag ? join(name) : name;
    add(joined, start, name.length, roles);
    if (isTag && /^\p{Ll}/u.test(joined)) add(joined[0]!.toUpperCase() + joined.slice(1), start, name.length, roles);
  }
  for (const { text: name, start } of templateUses(embeddedBlocks, isSvelte ? STORE : HYPHENATED)) {
    const role = name.startsWith("v-") ? BARE : KEY;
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
  const specifiers = read.filter(([, found]) => found.length);
  const leads: Leads = { script: sup.id, specifiers, isDegraded };
  const note = specifiers.length || isDegraded ? { note: JSON.stringify(leads) } : {};
  return { language: sup.id, text, names, places: Uint32Array.from(places), ...note };
}

/** Adds the files that the blocks of a component lead to, from the `note` that `scriptOf` gave for its text. */
export async function addBlocks(
  row: EngineModule,
  projectRoot: string,
  workspace: WorkspaceConfig | undefined,
  opts: BuildOptions = {},
): Promise<void> {
  const { module, edges, note } = row;
  if (!note) return;
  const { script, specifiers, isDegraded } = JSON.parse(note) as Leads;
  if (isDegraded) {
    module.parserDegraded = true;
    row.fallbackReason ??= "queryFailure";
  }
  const sources = specifiers.flatMap(([language, found]) => {
    const block = { support: supportById(language)!, targetPolicy: specifierTargetPolicyFor(language) };
    return found.map((entry) => ({ entry, ...block }));
  });
  const read = resolveSpecifierEdges(
    module.file,
    projectRoot,
    workspace,
    opts,
    supportById(script)!,
    sources,
    () => {},
  );
  for (const edge of await read) {
    const resolved = edge.to.type === "file" ? edge.to.path : { external: edge.to.name };
    module.imports.push({ kind: "star", from: edge.raw, resolved });
    edges.push(edge);
  }
}
