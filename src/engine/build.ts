/** Indexes the files that the Rust engine owns, for the build of a project index. */
import { isUtf8 } from "node:buffer";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { isMainThread } from "node:worker_threads";
import { engineFactsStore, type EngineFactsStore } from "../indexer/build-cache/module-cache.js";
import { initCacheReport, recordFileFailure } from "../indexer/build-cache/reports.js";
import { contentIdentity, sourceMatchesSignature, type ContentSignature } from "../indexer/parsed-cache.js";
import type { BuildOptions, BuildReport, ProjectIndex } from "../indexer/types.js";
import { supportForFileWithoutHeaderSample } from "../languages.js";
import { extractAngularJsFileFacts } from "../languages/frameworks/angularjs.js";
import { getLanguageById } from "../languages/registry.js";
import type { LanguageDefinition } from "../languages/types.js";
import { recordNativeBackendOutcome, recordParserBackendDegradation } from "../native/native-backend-report.js";
import { parseJsonc } from "../util/comments.js";
import { mapLimit } from "../util/concurrency.js";
import { NO_FILE, readFileState, SOME_FILE, type FileState, type FileStates } from "../util/file-state.js";
import { confineResolvedPath, fileIdentityKey, isFileIdentityCaseInsensitive, normalizePath } from "../util/paths.js";
import { GO_MODULE_MANIFEST, GO_WORKSPACE_MANIFEST, parseGoWorkModuleRoots } from "../util/resolution/go.js";
import { parseSyntaxTree } from "../util/syntax-tree.js";
import { fileExists, type WorkspaceConfig } from "../util/workspace.js";
import type { EngineBinding, EngineGeneration, EngineManifest } from "./contracts.js";
import { decodeModules, type EngineModule } from "./modules.js";
import type { EngineSelection } from "./selection.js";
import { attachEngineView, type EngineView } from "./view.js";

const READ_CONCURRENCY = 32;

/** The newest finished state of one owner, such as an agent session. It lives as long as the owner keeps it. */
export type EngineHistory = { newest?: EngineView };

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
  onRead?: () => void;
};

export type EngineBuild = {
  /** What the engine made of each owned file, by its listed spelling. */
  rows: ReadonlyMap<string, EngineModule>;
  /** The files for which this build could not restore source facts. */
  read: ReadonlySet<string>;
  /** Names this engine and all texts that the answers follow. */
  texts: string;
  /** The manifests and the unlisted files that the engine read or looked for, as it found them. */
  inputs: FileStates;
  /** Whether a file failed for a reason that may be gone the next time. */
  isUnsettled: boolean;
  /** Adds this build's extraction, failed file and cache counts to the shared report. */
  reportFiles(report: BuildReport | undefined): void;
  /**
   * Lets a finished index answer from this build, and the next build of the owner start from it. With a disk cache the
   * next process can start from it too. Until somebody calls it the build leaves no trace.
   */
  publish(index: ProjectIndex): void;
};

let leavesMemory = false;

/** The system drops the memory of a process at once. Taking a large generation apart before that delays its end. */
function leaveMemoryAtExit({ EngineGeneration }: EngineBinding): void {
  if (leavesMemory || !isMainThread) return;
  leavesMemory = true;
  process.once("exit", () => EngineGeneration.leaveMemory());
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
  const base = history?.newest;
  const origin = base?.generation ?? engine.EngineGeneration.empty(root, isFileIdentityCaseInsensitive());
  const threads = opts?.threads ?? 0;
  const inputs = new Map<string, FileState>();
  const readFound: ReadManifests = async (wanted) => {
    const entries = await mapLimit(wanted, READ_CONCURRENCY, async (file) => {
      const { text, state } = await readFileState(file, readManifest);
      inputs.set(file, state);
      // A refused manifest may hold anything, like a broken one. Only a missing one holds nothing.
      if (state === NO_FILE) return undefined;
      return text === undefined ? { path: file } : { path: file, text };
    });
    return entries.filter((entry) => entry !== undefined);
  };
  const manifests = (
    await Promise.all([readGoManifests(root, listed, readFound), readNodeManifests(root, listed, readFound, workspace)])
  ).flat();
  clock("engine-manifests");
  const update = origin.update(
    listed.map(({ file, language, signature }) => {
      return { path: file, ...(language ? { language } : {}), ...(signature ? { signature } : {}) };
    }),
  );
  const staleFiles = (): OwnedFile[] => Array.from(update.stale(), (at) => listed[at]!).filter(isOwned);
  const engineBuild = origin.builtFrom();
  const store = engineFactsStore(projectRoot, opts, engineBuild);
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
    return text === undefined || text.includes("\uFFFD") ? decodeBytes(await readBytes(file)) : { text, isUtf8: true };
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
  const finished = update.finish(
    sources.map(({ text }) => text),
    signed,
    sources.map(({ isUtf8 }) => isUtf8),
    manifests,
    threads,
  );
  clock("engine-commit");
  // Discovery leaves out data files and what the project ignores. An import can lead to one all the same, also in place
  // of a listed file that it would find later. The earlier state may have led to some that are gone, and whoever loses
  // its file looks further. So this asks again until nothing is new.
  const unlisted = new Map<string, FileState>();
  const admitted = new Set<string>();
  let generation = finished;
  let sought: string[] = [];
  for (let next: EngineGeneration | null = finished; next; ) {
    generation = next;
    sought = generation.sought();
    const unseen = sought.filter((file) => !unlisted.has(file));
    const present = await presentFiles(unseen);
    for (const file of unseen) unlisted.set(file, NO_FILE);
    for (const file of present) unlisted.set(file, SOME_FILE);
    const confined = await mapLimit(present, READ_CONCURRENCY, (file) => confineResolvedPath(projectRoot, file));
    for (const file of confined) if (file !== null) admitted.add(file);
    next = generation.beside(sought.filter((file) => admitted.has(file)));
  }
  for (const file of sought) inputs.set(file, unlisted.get(file)!);
  clock("engine-unlisted");
  const { factsUs, tablesUs, unsettled } = generation.work();
  if (opts?.report) {
    const parts = { "engine-commit-facts": factsUs, "engine-commit-tables": tablesUs };
    (opts.report.timings.steps ??= []).push(...Object.entries(parts).map(([name, us]) => ({ name, ms: us / 1000 })));
  }
  const view = createView(engine, generation, listed);
  await addAngularJsFacts(view, base, async (file) => knownText?.(file) ?? decodeBytes(await readBytes(file)).text);
  clock("engine-modules");
  /** Keeps what this build read. Facts under a signature have to be those of the content that it names. */
  const keepFacts = (to: EngineFactsStore): void => {
    if (stale.length) {
      const numbers = generation.files();
      const facts = generation.keep(staleAt.map((at) => numbers[at]!));
      for (const [at, each] of stale.entries()) {
        const own = signed[at] ? facts[at] : undefined;
        if (own) rekeyed.push({ ...each, facts: own });
      }
    }
    to.keep(rekeyed);
  };
  const rows = new Map(Array.from(view.files.values(), (row) => [row.module.file, row]));
  return {
    rows,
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
        const { module, failure, fallbackReason } = rows.get(file)!;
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
        if (module.parserDegraded) {
          recordParserBackendDegradation(report, {
            file,
            languageId: support.id,
            nativeError: failure ?? "The source contains bytes that are not UTF-8",
          });
        }
      }
    },
    publish: (index) => {
      attachEngineView(index, view);
      // Another build may have finished in between. Its state is as good a start for the next one.
      if (history && history.newest === base) history.newest = view;
      if (store) keepFacts(store);
    },
  };
}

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

function readsManifests(language: string | undefined, manifests: ManifestKind): boolean {
  return !!language && getLanguageById(language)?.rustEngineManifests === manifests;
}

/** The directories of the files in some languages and those around them, up to the project root. */
function directoriesOf(root: string, listed: readonly ListedFile[], manifests: ManifestKind): Set<string> {
  const directories = new Set<string>();
  for (const { file, language } of listed) {
    if (!readsManifests(language, manifests)) continue;
    let directory = path.posix.dirname(file);
    while (directory.length >= root.length && !directories.has(directory)) {
      directories.add(directory);
      directory = path.posix.dirname(directory);
    }
  }
  return directories;
}

/** The files that there are among some paths. */
async function presentFiles(paths: string[]): Promise<string[]> {
  const inDirectories = new Map<string, string[]>();
  for (const file of paths) {
    const directory = path.posix.dirname(file);
    const known = inDirectories.get(directory);
    if (known) known.push(file);
    else inDirectories.set(directory, [file]);
  }
  // One import can ask for twenty files, and hardly any is there. Its directory tells that at once.
  const named = await mapLimit([...inDirectories], READ_CONCURRENCY, async ([directory, files]) => {
    const names = await readdir(directory).catch(() => []);
    const present = new Set(names.map((name) => fileIdentityKey(`${directory}/${name}`)));
    return files.filter((file) => present.has(fileIdentityKey(file)));
  });
  const candidates = named.flat();
  const isThere = await mapLimit(candidates, READ_CONCURRENCY, fileExists);
  return candidates.filter((_, at) => isThere[at]);
}

/** Reads the manifests among some paths. */
type ReadManifests = (files: string[]) => Promise<EngineManifest[]>;

/** The Go manifests that the directories of the project's files lead through, and those a workspace names. */
async function readGoManifests(
  root: string,
  listed: readonly ListedFile[],
  read: ReadManifests,
): Promise<EngineManifest[]> {
  const directories = directoriesOf(root, listed, "go-module");
  const workspaces = await read(Array.from(directories, (directory) => `${directory}/${GO_WORKSPACE_MANIFEST}`));
  for (const workspace of workspaces) {
    const roots = parseGoWorkModuleRoots(workspace.path, workspace.text ?? "");
    for (const used of roots) directories.add(normalizePath(used));
  }
  return [...workspaces, ...(await read(Array.from(directories, (directory) => `${directory}/${GO_MODULE_MANIFEST}`)))];
}

/** The name of the config whose options hold for the files in its directory and below. */
const COMPILER_CONFIG = "tsconfig.json";

/**
 * The manifests that place the imports of Node packages: each `package.json` and `tsconfig.json` that the directories of
 * the project's files lead through, every config that one of those extends, and which packages import each other by name.
 */
async function readNodeManifests(
  root: string,
  listed: readonly ListedFile[],
  read: ReadManifests,
  workspace: WorkspaceConfig | undefined,
): Promise<EngineManifest[]> {
  const directories = directoriesOf(root, listed, "node-package");
  if (!directories.size) return [];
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

/** Decodes the owned files. Two indexes never share an object that a caller could change. */
function createView(binding: EngineBinding, generation: EngineGeneration, listed: readonly ListedFile[]): EngineView {
  const files = new Map<number, EngineModule>();
  const numbers = new Map<string, number>();
  const paths = new Map<number, string>();
  for (const [at, number] of generation.files().entries()) {
    const { file, language } = listed[at]!;
    paths.set(number, file);
    if (language) numbers.set(fileIdentityKey(file), number);
  }
  const columns = generation.modules(Uint32Array.from(numbers.values()));
  decodeModules(
    columns,
    (number) => paths.get(number) ?? generation.path(number),
    (number, decoded) => files.set(number, decoded),
  );
  return { binding, generation, files, numbers };
}

/**
 * Reads the texts that use AngularJS once more for what its file graph needs: which names they register and mention. A
 * file that did not change since `base` keeps what was found there.
 */
async function addAngularJsFacts(
  { files, generation }: EngineView,
  base: EngineView | undefined,
  readSource: (file: string) => Promise<string | null>,
): Promise<void> {
  const users = [...files].filter(([, { hasAngular }]) => hasAngular);
  await mapLimit(users, READ_CONCURRENCY, async ([number, { module }]) => {
    const known = base?.files.get(number);
    const source = await readSource(module.file);
    const support = supportForFileWithoutHeaderSample(module.file);
    if (source === null || !support || !generation.holds(number, source)) return;
    const isKept = !!known && !!base?.generation.holds(number, source);
    const facts = isKept
      ? known.module.angularJsFacts
      : extractAngularJsFileFacts(source, parseSyntaxTree(source, support).tree ?? undefined);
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
