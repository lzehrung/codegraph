/** Indexes the files that the Rust engine owns, for the build of a project index. */
import { isUtf8 } from "node:buffer";
import fsp from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { isMainThread } from "node:worker_threads";
import type { GraphBuildOptions } from "../graphs/types.js";
import type { Edge } from "../types.js";
import { engineFactsStore } from "../indexer/build-cache/module-cache.js";
import { normalizeGraphOptions } from "../indexer/build-cache/options.js";
import { initCacheReport, recordFileFailure } from "../indexer/build-cache/reports.js";
import { dependencyFamilyOfLanguage } from "../languages/families.js";
import { contentIdentity, sourceMatchesSignature, type ContentSignature } from "../indexer/parsed-cache.js";
import type { BuildOptions, BuildReport, ModuleIndex, ProjectIndex } from "../indexer/types.js";
import {
  normalizeLanguageExtensions,
  supportForFileWithoutHeaderSample,
  type LanguageExtensionMap,
} from "../languages.js";
import { mappedLanguageIdForFile } from "../languages/extension-mapping.js";
import { prepareSourceInput } from "../languages/file-prep.js";
import { ANGULAR_JS_GLOBAL, extractAngularJsFileFacts } from "../languages/frameworks/angularjs.js";
import { getLanguageById } from "../languages/registry.js";
import { sfcFrameworkForLanguage } from "../languages/sfc.js";
import type { LanguageDefinition } from "../languages/types.js";
import { recordNativeBackendOutcome, recordParserBackendDegradation } from "../native/native-backend-report.js";
import { parseJsonc } from "../util/comments.js";
import { mapLimit } from "../util/concurrency.js";
import type { Observation, Observations } from "../util/observation-types.js";
import { collectResolutionProbes, observeFiles, observeText } from "../util/observation.js";
import { withResolutionProbes, type ResolutionProbeLog } from "../util/fs-probe-cache.js";
import { readCsharpManifests } from "../util/csharp-project-usings.js";
import { directoriesAround, fileIdentityKey, isFileIdentityCaseInsensitive, normalizePath } from "../util/paths.js";
import { resolveImportSpecifier } from "../util/resolution.js";
import { JVM_PACKAGE_MANIFEST_NAMES, PHP_PACKAGE_MANIFEST_NAMES } from "../util/resolution/files.js";
import { readGoManifests } from "../util/resolution/go.js";
import { readCargoManifests } from "../util/resolution/cargo-targets.js";
import { readPythonManifests } from "../util/resolution/python-roots.js";
import { parseSyntaxTree } from "../util/syntax-tree.js";
import { loadWorkspaceConfig, type WorkspaceConfig } from "../util/workspace.js";
import { addBlocks, scriptsOf, type StoredEdges } from "./components.js";
import type { EngineBinding, EngineGeneration, EngineManifest } from "./contracts.js";
import {
  decodeDeclarations,
  decodeModules,
  readListsFrom,
  type EngineDeclarations,
  type EngineModule,
} from "./modules.js";
import type { EngineSelection } from "./selection.js";
import { attachEngineView, type EngineHistory, type EngineView } from "./view.js";

const READ_CONCURRENCY = 32;

export type EngineBuildInput = {
  selection: EngineSelection;
  projectRoot: string;
  /** Every file of the project, also those of the other engine, as the build lists them. */
  files: readonly string[];
  /** What the build knows about the content of a listed file. */
  signatureOf: (file: string) => ContentSignature | undefined;
  /** The text of a file that the build has read already. */
  knownText?: (file: string) => string | undefined;
  /** The bytes of a file, or null for one that cannot be read. */
  readBytes: (file: string) => Promise<Buffer | null>;
  /** The text of a manifest. It rejects for one that is missing, cannot be read, or lies outside what may be read. */
  readManifest: (file: string) => Promise<string>;
  opts: BuildOptions | undefined;
  history: EngineHistory | undefined;
  workspaceConfig: WorkspaceConfig | undefined;
  /** Whether the caller has the file graph already, so that nobody has to work out its edges. Nothing has changed then. */
  hasGraph?: boolean;
  /** The edges that the build before this one found for a file, if its text is still the same. */
  storedEdges?: (file: string) => readonly Edge[] | undefined;
  /** Whether that build did not have all of `files`. */
  hasNewFiles?: boolean;
  onRead?: () => void;
};

export type EngineBuild = {
  /** What the engine made of each owned file, by its listed spelling. */
  rows: ReadonlyMap<string, EngineModule>;
  /** What answers questions about these files, also before an index has them. */
  view: EngineView;
  /** The files for which this build could not restore source facts. */
  read: ReadonlySet<string>;
  /** Names this engine and all texts that the answers follow. */
  texts: string;
  /** The manifests and unlisted files that the engine read or looked for, as it saw them, and the sources it could not read. */
  inputs: Observations;
  /** Whether a file failed for a reason that may be gone the next time. */
  isUnsettled: boolean;
  /** Adds this build's extraction, failed file and cache counts to the shared report. */
  reportFiles(report: BuildReport | undefined): void;
  /**
   * Lets a finished index answer from this build, and the next build of the owner start from it. With a disk cache the
   * next process can start from it too. Until somebody calls it the build leaves no trace.
   */
  publish(index?: ProjectIndex): void;
};

let leavesMemory = false;

/** The system drops the memory of a process at once. Taking a large generation apart before that delays its end. */
function leaveMemoryAtExit({ EngineGeneration }: EngineBinding): void {
  if (leavesMemory || !isMainThread) return;
  leavesMemory = true;
  process.once("exit", () => EngineGeneration.leaveMemory());
}

/** Reads some files for somebody who has no index of them. */
export async function readWithEngine(
  selection: EngineSelection,
  projectRoot: string,
  files: readonly string[],
  {
    opts,
    knownText,
    signatureOf = () => undefined,
    history,
  }: Pick<EngineBuildInput, "opts" | "knownText"> & Partial<Pick<EngineBuildInput, "signatureOf" | "history">>,
): Promise<EngineBuild> {
  const build = await buildWithEngine({
    selection,
    projectRoot,
    files,
    signatureOf,
    ...(knownText ? { knownText } : {}),
    readBytes: (file) => fsp.readFile(file).catch(() => null),
    readManifest: (file) => fsp.readFile(file, "utf8"),
    opts,
    history,
    workspaceConfig: await loadWorkspaceConfig(projectRoot),
  });
  if (history) build.publish();
  return build;
}

export async function buildWithEngine(input: EngineBuildInput): Promise<EngineBuild> {
  const { selection, projectRoot, files, signatureOf, knownText, readBytes, readManifest, opts, history, onRead } =
    input;
  const workspace = input.workspaceConfig;
  const { engine, languages } = selection;
  leaveMemoryAtExit(engine);
  const root = normalizePath(path.resolve(projectRoot));
  const listed: ListedFile[] = files.map((file) => {
    const language = languages.get(file);
    return language ? { file, language, signature: contentIdentity(signatureOf(file)) } : { file };
  });
  // Answers list files in this order, and a caller can name them in any other.
  listed.sort((left, right) => (left.file < right.file ? -1 : 1));
  const clock = stepClock(opts?.report);
  const graphOptions = normalizeGraphOptions(opts?.graph);
  const guessesImports = !!graphOptions.dynamicImportHeuristics;
  // What a heuristic found in a text stands beside its facts.
  const base = history?.newest?.guessesImports === guessesImports ? history.newest : undefined;
  const origin = base?.generation ?? engine.EngineGeneration.empty(root, isFileIdentityCaseInsensitive());
  const threads = opts?.threads ?? 0;
  const inputs = new Map<string, Observation>();
  const readFound: ReadManifests = async (wanted) => {
    const entries = await mapLimit(wanted, READ_CONCURRENCY, async (file) => {
      const { text, seen } = await observeText(file, readManifest);
      inputs.set(file, seen);
      // A refused manifest may hold anything, like a broken one. Only a missing one holds nothing.
      if (seen === "absent") return undefined;
      return text === undefined ? { path: file } : { path: file, text };
    });
    return entries.filter((entry) => entry !== undefined);
  };
  const groups = filesByManifestKind(listed);
  const pending: Promise<EngineManifest[]>[] = [];
  for (const kind of [
    "go-module",
    "node-package",
    "python-project",
    "cargo",
    "csharp-project",
    "jvm",
    "php",
  ] as const) {
    const files = groups.get(kind);
    if (!files) continue;
    switch (kind) {
      case "go-module":
        pending.push(readGoManifests(directoriesAround(root, files), readFound));
        break;
      case "node-package":
        pending.push(readNodeManifests(root, directoriesAround(root, files), readFound, workspace));
        break;
      case "python-project":
        pending.push(readPythonManifests(directoriesAround(root, files), readFound));
        break;
      case "cargo":
        pending.push(
          readCargoManifests(directoriesAround(root, files), async (paths) => {
            const observed = await observeFiles(root, paths);
            for (const [file, seen] of observed) inputs.set(file, seen);
            return readFound(paths.filter((file) => observed.get(file) === "file"));
          }),
        );
        break;
      case "csharp-project":
        pending.push(readCsharpManifests(root, files, opts?.languageExtensions, readFound));
        break;
      case "jvm":
        pending.push(readBuildDirectories(root, files, inputs));
        break;
      case "php":
        pending.push(readComposerManifests(root, files, readFound));
        break;
    }
  }
  const manifests = (await Promise.all(pending)).flat();
  clock("engine-manifests");
  const update = origin.update(
    listed.map(({ file, language, signature }) => {
      const listedAs = language && listedLanguage(file, language, opts?.languageExtensions);
      return { path: file, ...(listedAs ? { language: listedAs } : {}), ...(signature ? { signature } : {}) };
    }),
  );
  const staleFiles = (): OwnedFile[] => Array.from(update.stale(), (at) => listed[at]!).filter(isOwned);
  const engineBuild = origin.builtFrom();
  const store = engineFactsStore(projectRoot, opts, guessesImports ? `${engineBuild}+heuristics` : engineBuild);
  // What an owner has is never older than the store.
  const stored = store && !base ? store.find(staleFiles()) : undefined;
  if (stored) update.restore(stored.exact, threads);
  clock("engine-restore");
  let staleAt = update.stale();
  let stale = Array.from(staleAt, (at) => listed[at]!).filter(isOwned);
  if (stale.length) onRead?.();
  let sources = await mapLimit(stale, READ_CONCURRENCY, async ({ file }): Promise<Source> => {
    const text = knownText?.(file);
    // Bytes that are not UTF-8 decode to U+FFFD, so only a text with one, which a file can also hold, needs its bytes.
    if (text !== undefined && !text.includes("\uFFFD")) return { text, isUtf8: true };
    const bytes = await readBytes(file);
    // The system can grant later what it refused, and the signature of the file does not tell.
    if (!bytes) inputs.set(file, "unreadable");
    return decodeBytes(bytes);
  });
  clock("engine-read");
  // Only a later update or process asks what the signatures vouch for, so a build without either saves the work.
  const isAsked = !!history || !!store;
  let signed = sources.map(
    ({ text }, at) => isAsked && text !== null && sourceMatchesSignature(text, signatureOf(stale[at]!.file)),
  );
  const rekeyed: (OwnedFile & { facts: Uint8Array })[] = [];
  if (stored?.unsigned) {
    // Staging changes the kind of signature. Restore the old facts only when both identities vouch for these bytes.
    const unsigned = stored.unsigned;
    const proofs = stale.map(({ file }, at) => {
      const prior = unsigned.get(file);
      const { text, isUtf8 } = sources[at]!;
      return prior && signed[at] && isUtf8 && text !== null && sourceMatchesSignature(text, prior)
        ? prior.facts
        : undefined;
    });
    if (proofs.some(Boolean)) {
      update.restore(proofs, threads);
      const remaining = update.stale();
      const pending = new Set(remaining);
      const needsExtraction = (_: unknown, at: number): boolean => pending.has(staleAt[at]!);
      for (const [at, facts] of proofs.entries()) {
        if (facts && !pending.has(staleAt[at]!)) rekeyed.push({ ...stale[at]!, facts });
      }
      stale = stale.filter(needsExtraction);
      sources = sources.filter(needsExtraction);
      signed = signed.filter(needsExtraction);
      staleAt = remaining;
    }
  }
  const texts = sources.map(({ text }) => text);
  const finished = update.finish(
    texts,
    scriptsOf(update, stale, texts, threads, guessesImports ? root : undefined),
    signed,
    sources.map(({ isUtf8 }) => isUtf8),
    manifests,
    threads,
  );
  // What follows keeps this function alive until the index is finished, but not the text of the whole project.
  sources = [];
  texts.length = 0;
  clock("engine-commit");
  // Discovery leaves out data files and what the project ignores. An import can lead to one all the same, also in place
  // of a listed file that it would find later. The earlier state may have led to some that are gone, and whoever loses
  // its file looks further. So this asks again until nothing is new.
  const unlisted = new Map<string, Observation>();
  const redirects = redirectsImports(graphOptions) ? new Redirects(root, listed, graphOptions) : undefined;
  const probes: ResolutionProbeLog | undefined =
    redirects || guessesImports ? { id: Symbol(), paths: new Map(), texts: new Map() } : undefined;
  let generation = finished;
  let sought: string[] = [];
  for (let next: EngineGeneration | null = finished; next; ) {
    generation = next;
    sought = generation.sought();
    const unseen = sought.filter((file) => !unlisted.has(file));
    for (const [file, seen] of await observeFiles(projectRoot, unseen)) unlisted.set(file, seen);
    const files = sought.filter((file) => unlisted.get(file) === "file");
    // Something else is there, and nobody knows what. An import leads to it all the same.
    const closed = sought.filter((file) => unlisted.get(file) !== "file" && unlisted.get(file) !== "absent");
    if (redirects) await withResolutionProbes(probes, () => redirects.follow(generation));
    next = generation.beside([...files, ...(redirects?.targets ?? [])], closed, redirects?.manifests ?? []);
  }
  for (const file of sought) inputs.set(file, unlisted.get(file)!);
  clock("engine-unlisted");
  const { factsUs, tablesUs, unsettled } = generation.work();
  if (opts?.report) {
    const parts = { "engine-commit-facts": factsUs, "engine-commit-tables": tablesUs };
    (opts.report.timings.steps ??= []).push(...Object.entries(parts).map(([name, us]) => ({ name, ms: us / 1000 })));
  }
  const { view, angular } = createView(engine, generation, listed, base, guessesImports, !input.hasGraph);
  const collecting = { ...opts, ...graphOptions };
  const storedFor = ({ module: { file } }: EngineModule): StoredEdges | undefined => {
    // Whoever keeps the probes of a build compares all of them with those of the next one.
    const edges = probes ? undefined : input.storedEdges?.(file);
    return edges && { edges, isCurrent: !!input.hasGraph, hasNewFiles: !!input.hasNewFiles };
  };
  await withResolutionProbes(probes, () =>
    mapLimit([...view.files.values()], READ_CONCURRENCY, (row) =>
      addBlocks(row, projectRoot, workspace, collecting, row.note ? storedFor(row) : undefined),
    ),
  );
  if (probes) await collectResolutionProbes(root, probes, inputs);
  const readText = async (file: string): Promise<string | null> =>
    knownText?.(file) ?? decodeBytes(await readBytes(file)).text;
  await addAngularJsFacts(view, angular, base, readText, opts?.languageExtensions);
  clock("engine-modules");
  /** What this build read. Facts under a signature have to be those of the content that it names. */
  function* factsRead(): Generator<OwnedFile & { facts: Uint8Array }> {
    yield* rekeyed;
    const numbers = generation.files();
    for (let from = 0; from < stale.length; from += KEPT_AT_ONCE) {
      const facts = generation.keep(staleAt.slice(from, from + KEPT_AT_ONCE).map((at) => numbers[at]!));
      for (const [at, own] of facts.entries()) {
        if (!own) continue;
        if (signed[from + at]) yield { ...stale[from + at]!, facts: own };
        // The collector would free what a large project has here long after the last row is written.
        if (own.buffer.byteLength === own.byteLength) own.buffer.transfer(0);
      }
    }
  }
  const rows = new Map(Array.from(view.files.values(), (row) => [row.module.file, row]));
  return {
    rows,
    view,
    read: new Set(stale.map(({ file }) => file)),
    texts: `${engineBuild}:${generation.texts()}`,
    inputs,
    isUnsettled: unsettled > 0,
    reportFiles: (report) => {
      if (!report) return;
      if (report.engine) {
        report.engine.addon = { layout: engine.engineLayout(), digest: generation.builtFrom() };
        for (const family of selection.families) report.engine.families[family]!.engine = "rust";
      }
      if (opts?.cache && opts.cache !== "off") {
        const cache = initCacheReport(report, opts.cache)!;
        cache.hits += rows.size - stale.length;
        cache.misses += stale.length;
      }
      for (const { file } of stale) {
        const { module, failure, degraded, fallbackReason } = rows.get(file)!;
        if (failure) recordFileFailure(report, file, failure);
        const support = supportForFileWithoutHeaderSample(file, opts?.languageExtensions);
        if (!support) continue;
        recordNativeBackendOutcome(report, {
          usedNative: module.nativeOutcome === "used",
          support,
          file,
          ...(fallbackReason ? { fallbackReason } : {}),
          ...(failure ? { error: failure } : {}),
        });
        if (degraded) recordParserBackendDegradation(report, { file, languageId: support.id, nativeError: degraded });
      }
    },
    publish: (index) => {
      if (index) attachEngineView(index, view);
      // Another build may have finished in between. Its state is as good a start for the next one.
      if (history && history.newest === base) history.newest = view;
      if (store && stale.length + rekeyed.length) store.keep(factsRead());
    },
  };
}

/** The language of a file as far as its name says it. The text of a component or a header says more. */
function listedLanguage(file: string, language: string, extensions: LanguageExtensionMap | undefined): string {
  if (sfcFrameworkForLanguage(language)) return "js";
  const isHeader = path.extname(file).toLowerCase() === ".h";
  const isMapped = isHeader && mappedLanguageIdForFile(file, normalizeLanguageExtensions(extensions));
  return isHeader && !isMapped ? "c-header" : language;
}

/** How many files a walk decodes at a time. More saves no time, and the engine reads the details of all of them. */
const MOST_AHEAD = 256;

/** How many files write their facts at a time: enough for all threads, and little memory. */
const KEPT_AT_ONCE = 64;

/** The text of a stale file, or null for none, and whether the bytes of the file are UTF-8. */
type Source = { text: string | null; isUtf8: boolean };

/**
 * What bytes hold as UTF-8. Bytes that start with the mark of UTF-16 hold nothing for the engine: what is decoded from
 * them as UTF-8 is not their text.
 */
function decodeBytes(bytes: Buffer | null): Source {
  const isUtf16 = (bytes?.[0] === 0xff && bytes[1] === 0xfe) || (bytes?.[0] === 0xfe && bytes[1] === 0xff);
  if (!bytes || isUtf16) return { text: null, isUtf8: true };
  return { text: bytes.toString("utf8"), isUtf8: isUtf8(bytes) };
}

type OwnedFile = { file: string; language: string; signature: string | undefined };
type ListedFile = OwnedFile | { file: string; language?: undefined; signature?: undefined };

const isOwned = (listed: ListedFile): listed is OwnedFile => listed.language !== undefined;

type ManifestKind = NonNullable<LanguageDefinition["rustEngineManifests"]>;

/** Whether the imports of a language follow these manifests. */
export function readsManifests(language: string | undefined, manifests: ManifestKind | undefined): boolean {
  return !!language && getLanguageById(language)?.rustEngineManifests === manifests;
}

/** Families whose languages name no kind of manifest: all of them have the same one, or they are on trial. */
const KIND_BY_FAMILY: Readonly<Record<string, "jvm" | "php">> = { jvm: "jvm", php: "php" };
type FamilyManifestKind = ManifestKind | "jvm" | "php";

/** Group files once; a language only asks for manifests it knows how to use. */
function filesByManifestKind(listed: readonly ListedFile[]): Map<FamilyManifestKind, string[]> {
  const byLanguage = new Map<string, FamilyManifestKind>();
  const groups = new Map<FamilyManifestKind, string[]>();
  for (const { file, language } of listed) {
    if (!language) continue;
    let kind = byLanguage.get(language);
    if (!kind) {
      const manifest = getLanguageById(language)?.rustEngineManifests;
      kind = KIND_BY_FAMILY[dependencyFamilyOfLanguage(language)] ?? manifest ?? "none";
      byLanguage.set(language, kind);
    }
    if (kind === "none") continue;
    const group = groups.get(kind);
    if (group) group.push(file);
    else groups.set(kind, [file]);
  }
  return groups;
}

/** Reads the manifests among some paths. */
type ReadManifests = (files: string[]) => Promise<EngineManifest[]>;

/** Build files mark directory boundaries; their contents do not affect name lookup. */
async function readBuildDirectories(
  root: string,
  files: readonly string[],
  inputs: Map<string, Observation>,
): Promise<EngineManifest[]> {
  const directories = directoriesAround(root, files);
  const wanted = [...directories].flatMap((dir) =>
    JVM_PACKAGE_MANIFEST_NAMES.map((name) => path.posix.join(dir, name)),
  );
  const found = new Set<string>();
  for (const [file, seen] of await observeFiles(root, wanted)) {
    inputs.set(file, seen);
    if (seen === "file") found.add(path.posix.dirname(file));
  }
  return [...found].map((dir) => ({ path: path.posix.join(dir, ".build-directory"), text: "" }));
}

/** Where the autoloader of each PHP package around the files finds its classes. */
function readComposerManifests(root: string, files: readonly string[], read: ReadManifests): Promise<EngineManifest[]> {
  const directories = [...directoriesAround(root, files)];
  return read(directories.flatMap((dir) => PHP_PACKAGE_MANIFEST_NAMES.map((name) => path.posix.join(dir, name))));
}

/** The name of the config whose options hold for the files in its directory and below. */
const COMPILER_CONFIG = "tsconfig.json";

/**
 * The manifests that place the imports of Node packages: each `package.json` and `tsconfig.json` that the directories of
 * the project's files lead through, every config that one of those extends, and which packages import each other by name.
 */
async function readNodeManifests(
  root: string,
  directories: ReadonlySet<string>,
  read: ReadManifests,
  workspace: WorkspaceConfig | undefined,
): Promise<EngineManifest[]> {
  const [packages, nearest] = await Promise.all([
    read(Array.from(directories, (directory) => `${directory}/package.json`)),
    read(Array.from(directories, (directory) => `${directory}/${COMPILER_CONFIG}`)),
  ]);
  const configs = new Map(nearest.map((config) => [config.path, config]));
  for (let open = nearest; open.length; ) {
    const wanted = new Set(open.flatMap(({ path: file, text }) => extendedConfigs(root, file, text)));
    open = await read([...wanted].filter((file) => !configs.has(file)));
    for (const config of open) configs.set(config.path, config);
  }
  const linked = Array.from(workspace?.packages.values() ?? [], (each) => normalizePath(each.path));
  // A package manager puts a link to each of them there.
  return [...packages, ...configs.values(), { path: `${root}/node_modules`, text: linked.sort().join("\n") }];
}

/** Whether the options of a build lead imports to files that the project does not name itself. */
function redirectsImports({ resolveNodeModules, resolutionHints }: GraphBuildOptions): boolean {
  return !!resolveNodeModules || !!resolutionHints?.length;
}

/** Follows the options of a build for the imports that the engine finds nowhere, and tells it where they lead. */
class Redirects {
  /** The files that nobody lists. */
  readonly targets = new Set<string>();
  manifests: EngineManifest[] = [];
  private readonly known = new Set<string>();
  private readonly rows = new Map<string, string[]>();
  private readonly languages: ReadonlyMap<string, string>;
  private readonly listed: ReadonlySet<string>;

  constructor(
    private readonly root: string,
    listed: readonly ListedFile[],
    private readonly options: GraphBuildOptions,
  ) {
    // A language on trial says nothing about manifests, and the options can hold for it.
    const followed = ["node-package", "include-path", undefined] as const;
    const isFollowed = ({ language }: ListedFile): boolean => followed.some((kind) => readsManifests(language, kind));
    const importers = listed.filter(isFollowed).filter(isOwned);
    this.languages = new Map(importers.map(({ file, language }) => [file, language]));
    this.listed = new Set(listed.map(({ file }) => fileIdentityKey(file)));
  }

  /** Looks for what this state does not find and none before it has asked for. */
  async follow(generation: EngineGeneration): Promise<void> {
    const wanted: { directory: string; specifier: string; form: object; file: string; language: string }[] = [];
    const columns = generation.modules(generation.files(), ANGULAR_JS_GLOBAL, false);
    decodeModules(
      columns,
      (number) => generation.path(number),
      (_, { module: { file }, edges }) => {
        const language = this.languages.get(file);
        if (!language) return;
        const directory = path.posix.dirname(file);
        for (const { to, raw, includeForm } of edges) {
          const key = `${directory}\0${raw}`;
          if (to.type === "file" || /^[./]/.test(raw) || this.known.has(key)) continue;
          this.known.add(key);
          wanted.push({ directory, specifier: raw, form: includeForm ? { includeForm } : {}, file, language });
        }
      },
    );
    const conditions = ["import", "require"] as const;
    const found = await mapLimit(wanted, READ_CONCURRENCY, async ({ specifier, form, file, language }) => {
      const lookups = conditions.map((exportCondition) =>
        resolveImportSpecifier(this.root, file, specifier, language, { ...this.options, ...form, exportCondition }),
      );
      return (await Promise.all(lookups)).map((target) => (typeof target === "string" ? normalizePath(target) : ""));
    });
    for (const [at, targets] of found.entries()) {
      const { directory, specifier } = wanted[at]!;
      if (!targets.some(Boolean)) continue;
      for (const target of targets) {
        if (target && !this.listed.has(fileIdentityKey(target))) this.targets.add(target);
      }
      const rows = this.rows.get(directory) ?? [];
      this.rows.set(directory, [...rows, [specifier, ...targets].join("\t")]);
    }
    this.manifests = Array.from(this.rows, ([directory, rows]) => {
      return { path: `${directory}/.redirects`, text: rows.sort().join("\n") };
    });
  }
}

/** Where the configs that a config extends can stand: at a path, or in an installed package. */
function extendedConfigs(root: string, file: string, text: string | undefined): string[] {
  let bases: unknown;
  try {
    bases = parseJsonc<{ extends?: unknown } | null>(text ?? "{}")?.extends;
  } catch {
    return [];
  }
  const directory = path.posix.dirname(file);
  return [bases].flat().flatMap((base) => {
    if (typeof base !== "string") return [];
    const isPath = base.startsWith(".") || path.isAbsolute(base);
    const starts = isPath ? [directory] : ancestorsWithin(root, directory).map((each) => `${each}/node_modules`);
    return starts.flatMap((start) => {
      const target = normalizePath(path.resolve(start, base));
      return base.endsWith(".json") ? [target] : [`${target}.json`, `${target}/${COMPILER_CONFIG}`];
    });
  });
}

/** A directory and those around it, up to the project root. */
function ancestorsWithin(root: string, directory: string): string[] {
  const found: string[] = [];
  for (let at = directory; at.length >= root.length; at = path.posix.dirname(at)) found.push(at);
  return found;
}

/**
 * Decodes the owned files that say something new. The others keep their modules, so that an update makes few objects
 * however large the project is. The lists of a module come from the newest state that has it. They are the same in every
 * one, and none of the earlier states has to stay for them.
 */
function createView(
  binding: EngineBinding,
  generation: EngineGeneration,
  listed: readonly ListedFile[],
  base: EngineView | undefined,
  guessesImports: boolean,
  hasEdges: boolean,
): { view: EngineView; angular: ReadonlySet<number> } {
  const files = new Map<number, EngineModule>();
  const numbers = new Map<string, number>();
  const paths = new Map<number, string>();
  for (const [at, number] of generation.files().entries()) {
    const { file, language } = listed[at]!;
    paths.set(number, file);
    if (language) numbers.set(fileIdentityKey(file), number);
  }
  const pathOf = (number: number): string => paths.get(number) ?? generation.path(number);
  const decoded = new Map<number, EngineDeclarations>();
  // Whoever walks through a project asks for one file after the other, and each step reads further ahead. So the walk
  // needs few questions, and one from elsewhere decodes no file but its own.
  let order: number[] = [];
  let next = -1;
  let ahead = 1;
  const declarationsOf = (number: number): EngineDeclarations => {
    const known = decoded.get(number);
    if (known) return known;
    if (!order.length) order = [...files.keys()];
    const isStep = order[next] === number;
    ahead = isStep ? Math.min(2 * ahead, MOST_AHEAD) : 1;
    const wanted = isStep ? order.slice(next, next + ahead).filter((each) => !decoded.has(each)) : [number];
    next = isStep ? next + ahead : order.indexOf(number) + 1;
    decodeDeclarations(generation.declarations(Uint32Array.from(wanted)), pathOf, (at, each) => decoded.set(at, each));
    while (decoded.has(order[next]!)) next += 1;
    return decoded.get(number)!;
  };
  const lists = ({ file }: ModuleIndex): EngineDeclarations => declarationsOf(numbers.get(fileIdentityKey(file))!);
  const angular = new Set<number>();
  for (const [number, row] of modulesOf(generation, numbers, pathOf, base, angular, hasEdges)) {
    readListsFrom(row.module, lists);
    files.set(number, row);
  }
  return { view: { binding, generation, files, numbers, declarationsOf, guessesImports }, angular };
}

/**
 * The owned files, of which those that say what they said in `base` keep their row. This is no part of `createView`,
 * because whatever a view keeps of that function would keep `base` as well, and through it every state before.
 * `angular` gets the files with a new row that use AngularJS.
 */
function modulesOf(
  generation: EngineGeneration,
  numbers: ReadonlyMap<string, number>,
  pathOf: (number: number) => string,
  base: EngineView | undefined,
  angular: Set<number>,
  hasEdges: boolean,
): Map<number, EngineModule> {
  const rows = new Map<number, EngineModule>();
  const news = new Map<number, EngineModule>();
  const decode = (files: Iterable<number>, before?: EngineGeneration): void => {
    const columns = generation.modules(Uint32Array.from(files), ANGULAR_JS_GLOBAL, hasEdges, before);
    decodeModules(columns, pathOf, (number, module) => {
      news.set(number, module);
      if (module.hasAngular) angular.add(number);
    });
  };
  decode(numbers.values(), base?.generation);
  // Where the blocks of a component lead also follows from other files, so its module is a new one each time. And what a
  // build left out that had the file graph already is missing for the next one that has to make it.
  const isStale = ({ note, lacksEdges }: EngineModule): boolean => !!note || (hasEdges && !!lacksEdges);
  decode([...numbers.values()].filter((number) => !news.has(number) && isStale(base!.files.get(number)!)));
  for (const number of numbers.values()) rows.set(number, news.get(number) ?? base!.files.get(number)!);
  return rows;
}

/**
 * Reads the texts that use AngularJS once more for what its file graph needs: which names they register and mention. A
 * file that did not change since `base` keeps what was found there, and a module that was kept has it already.
 */
async function addAngularJsFacts(
  { files, generation }: EngineView,
  users: ReadonlySet<number>,
  base: EngineView | undefined,
  readSource: (file: string) => Promise<string | null>,
  languageExtensions: LanguageExtensionMap | undefined,
): Promise<void> {
  await mapLimit([...users], READ_CONCURRENCY, async (number) => {
    const { module } = files.get(number)!;
    const known = base?.files.get(number);
    const text = await readSource(module.file);
    if (text === null || !generation.holds(number, text)) return;
    const isKept = !!known && !!base?.generation.holds(number, text);
    const { source, sup } = await prepareSourceInput(module.file, { source: text, languageExtensions });
    const facts = isKept
      ? known.module.angularJsFacts
      : extractAngularJsFileFacts(source, parseSyntaxTree(source, sup).tree ?? undefined);
    if (facts) module.angularJsFacts = facts;
  });
}

/** Adds the time since the last call to the build report as a named step. */
function stepClock(report: BuildReport | undefined): (name: string) => void {
  let last = performance.now();
  return (name) => {
    const now = performance.now();
    if (report) (report.timings.steps ??= []).push({ name, ms: Math.round((now - last) * 10) / 10 });
    last = now;
  };
}
