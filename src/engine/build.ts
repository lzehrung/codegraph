/** Indexes the files that the Rust engine owns, for the build of a project index. */
import { isUtf8 } from "node:buffer";
import path from "node:path";
import { performance } from "node:perf_hooks";
import type { BuildOptions, BuildReport, ProjectIndex } from "../indexer/types.js";
import { getLanguageById } from "../languages/registry.js";
import type { LanguageDefinition } from "../languages/types.js";
import { mapLimit } from "../util/concurrency.js";
import { isMissingPathError } from "../util/errors.js";
import { isPlainRecord } from "../util/guards.js";
import { fileIdentityKey, isFileIdentityCaseInsensitive, normalizePath } from "../util/paths.js";
import { loadTsconfigResolutionFor } from "../util/resolution/tsconfig.js";
import { GO_MODULE_MANIFEST, GO_WORKSPACE_MANIFEST, parseGoWorkModuleRoots } from "../util/resolution/go.js";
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
  /** What names the content of an owned file, or undefined when nothing does. */
  signatureOf: (file: string) => string | undefined;
  /** Whether a text is the content that the signature of the file names. */
  isSigned: (file: string, text: string) => boolean;
  /** The text of a file, or null for one that cannot be read. */
  readSource: (file: string) => Promise<string | null>;
  /** The bytes of a file, or null for one that cannot be read. */
  readBytes: (file: string) => Promise<Buffer | null>;
  /** The text of a manifest. It rejects for one that is missing, cannot be read, or lies outside what may be read. */
  readManifest: (file: string) => Promise<string>;
  opts: BuildOptions | undefined;
  history: EngineHistory | undefined;
};

export type EngineBuild = {
  /** What the engine made of each owned file, by its listed spelling. */
  rows: ReadonlyMap<string, EngineModule>;
  /** The files whose text this build had to read. */
  read: ReadonlySet<string>;
  /**
   * Lets a finished index answer from this build, and the next build of the owner start from it. Until somebody calls
   * it the build leaves no trace.
   */
  publish(index: ProjectIndex): void;
};

export async function buildWithEngine(input: EngineBuildInput): Promise<EngineBuild> {
  const { selection, projectRoot, files, signatureOf, isSigned, readSource, readBytes, readManifest, opts, history } =
    input;
  const { engine, languages } = selection;
  const root = normalizePath(path.resolve(projectRoot));
  const listed = files.map((file) => ({ file, language: languages.get(file) }));
  const clock = stepClock(opts?.report);
  const base = history?.newest;
  const origin = base?.generation ?? engine.EngineGeneration.empty(root, isFileIdentityCaseInsensitive());
  const manifests = await Promise.all([
    readGoManifests(root, listed, readManifest),
    readModuleNames(root, listed, readManifest),
  ]);
  clock("engine-manifests");
  const update = origin.update(
    listed.map(({ file, language }) => {
      const signature = language ? signatureOf(file) : undefined;
      return { path: file, ...(language ? { language } : {}), ...(signature ? { signature } : {}) };
    }),
  );
  const stale = Array.from(update.stale(), (at) => listed[at]!.file);
  const sources = await mapLimit(stale, READ_CONCURRENCY, async (file): Promise<Source> => {
    const text = await readSource(file);
    // Bytes that are not UTF-8 decode to U+FFFD, so only a text with one, which a file can also hold, needs its bytes.
    return text?.includes("\uFFFD") ? decodeBytes(await readBytes(file)) : { text, isUtf8: true };
  });
  const texts = sources.map((source) => source.text);
  clock("engine-read");
  // Only a later update asks what the signatures vouch for, so a build without an owner saves the work.
  const signed = texts.map((text, at) => !!history && text !== null && isSigned(stale[at]!, text));
  const utf8 = sources.map((source) => source.isUtf8);
  const generation = update.finish(texts, signed, utf8, manifests.flat(), opts?.threads ?? 0);
  clock("engine-commit");
  if (opts?.report) {
    const { factsUs, tablesUs } = generation.work();
    const parts = { "engine-commit-facts": factsUs, "engine-commit-tables": tablesUs };
    (opts.report.timings.steps ??= []).push(...Object.entries(parts).map(([name, us]) => ({ name, ms: us / 1000 })));
  }
  const view = createView(engine, generation, listed);
  clock("engine-modules");
  return {
    rows: new Map(Array.from(view.files.values(), (row) => [row.module.file, row])),
    read: new Set(stale),
    publish: (index) => {
      attachEngineView(index, view);
      // Another build may have finished in between. Its state is as good a start for the next one.
      if (history && history.newest === base) history.newest = view;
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

type ListedFile = { file: string; language: string | undefined };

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

type ReadManifest = EngineBuildInput["readManifest"];

async function readEach(name: string, directories: Iterable<string>, read: ReadManifest): Promise<EngineManifest[]> {
  const entries = await mapLimit([...directories], READ_CONCURRENCY, async (directory) => {
    const file = `${directory}/${name}`;
    try {
      return { path: file, text: await read(file) };
    } catch (error) {
      // A refused manifest may hold anything, like a broken one. Only a missing one holds nothing.
      return isMissingPathError(error) ? undefined : { path: file };
    }
  });
  return entries.filter((entry) => entry !== undefined);
}

/** The Go manifests that the directories of the project's files lead through, and those a workspace names. */
async function readGoManifests(
  root: string,
  listed: readonly ListedFile[],
  read: ReadManifest,
): Promise<EngineManifest[]> {
  const directories = directoriesOf(root, listed, "go-module");
  const workspaces = await readEach(GO_WORKSPACE_MANIFEST, directories, read);
  for (const workspace of workspaces) {
    const roots = parseGoWorkModuleRoots(workspace.path, workspace.text ?? "");
    for (const used of roots) directories.add(normalizePath(used));
  }
  return [...workspaces, ...(await readEach(GO_MODULE_MANIFEST, directories, read))];
}

/** The dependencies of a package that its manager links to a folder instead of fetching them. */
const LINKED_DEPENDENCY = /^(?:workspace|file|link|portal):/;

/** What stands for every module name (`ANY_MODULE` in `engine/resolve`). */
const ANY_MODULE = "*";

/**
 * The starts of module names that can lead into the project without a relative path: its packages, what its packages
 * link, and what a config maps to its folders.
 */
async function readModuleNames(
  root: string,
  listed: readonly ListedFile[],
  read: ReadManifest,
): Promise<EngineManifest[]> {
  const directories = directoriesOf(root, listed, "node-package");
  if (!directories.size) return [];
  const names = new Set<string>();
  for (const { text } of await readEach("package.json", directories, read)) {
    for (const name of text === undefined ? [ANY_MODULE] : packageNames(text)) names.add(name);
  }
  // Every folder that a config looks names up in, whether or not a mapping leads there.
  const searched = new Set<string>();
  await mapLimit([...directories], READ_CONCURRENCY, async (directory) => {
    const { inputs, failed } = await loadTsconfigResolutionFor(`${directory}/index.ts`, root);
    if (failed) names.add(ANY_MODULE);
    if (!inputs) return;
    searched.add(normalizePath(inputs.baseUrl));
    for (const [pattern, targets] of Object.entries(inputs.paths)) {
      if (pattern !== "*") {
        names.add(startOfPattern(pattern));
        continue;
      }
      for (const target of targets) {
        if (/(?:^|\/)\*$/.test(target)) searched.add(normalizePath(path.resolve(inputs.baseUrl, target.slice(0, -1))));
        else names.add(ANY_MODULE);
      }
    }
  });
  for (const directory of directories) {
    if (searched.has(path.posix.dirname(directory))) names.add(path.posix.basename(directory));
  }
  for (const { file, language } of listed) {
    if (!readsManifests(language, "node-package") || !searched.has(path.posix.dirname(file))) continue;
    // `lib.d.ts` answers to `lib`, `lib.d` and its whole name.
    const name = path.posix.basename(file);
    for (let end = name.indexOf("."); end >= 0; end = name.indexOf(".", end + 1)) names.add(name.slice(0, end));
    names.add(name);
  }
  return [{ path: `${root}/tsconfig.json`, text: [...names].filter(Boolean).sort().join("\n") }];
}

/** The name of a package, and the names under which it links others. A package that is not valid JSON has none. */
function packageNames(text: string): string[] {
  let content: unknown;
  try {
    content = JSON.parse(text);
  } catch {
    return [];
  }
  if (!isPlainRecord(content)) return [];
  const linked = [content.dependencies, content.devDependencies, content.optionalDependencies, content.peerDependencies]
    .filter(isPlainRecord)
    .flatMap((dependencies) => Object.entries(dependencies))
    .filter(([, version]) => typeof version === "string" && LINKED_DEPENDENCY.test(version))
    .map(([name]) => name);
  return typeof content.name === "string" ? [content.name, ...linked] : linked;
}

/** `@app/*` is known by what stands before the star, and `~*` by nothing that ends with a segment. */
function startOfPattern(pattern: string): string {
  const star = pattern.indexOf("*");
  if (star < 0) return pattern;
  return pattern[star - 1] === "/" ? pattern.slice(0, star - 1) : ANY_MODULE;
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
    (number) => paths.get(number) ?? "",
    (number, decoded) => files.set(number, decoded),
  );
  return { binding, generation, files, numbers };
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
