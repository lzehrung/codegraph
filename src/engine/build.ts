/** Indexes the files that the Rust engine owns, for the build of a project index. */
import fsp from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import type { BuildOptions, BuildReport, ProjectIndex } from "../indexer/types.js";
import { mapLimit } from "../util/concurrency.js";
import { isMissingPathError } from "../util/errors.js";
import { fileIdentityKey, isFileIdentityCaseInsensitive, normalizePath } from "../util/paths.js";
import { parseJsonName } from "../util/project-files/parsers.js";
import { loadTsconfigResolutionInputsFor } from "../util/resolution/tsconfig.js";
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
  const { selection, projectRoot, files, signatureOf, isSigned, readSource, opts, history } = input;
  const { engine, languages } = selection;
  const root = normalizePath(path.resolve(projectRoot));
  // path-identity: spelling -- The selection was made for the spellings of this listing.
  const listed = files.map((file) => ({ file, language: languages.get(file) }));
  const clock = stepClock(opts?.report);
  const base = history?.newest;
  const origin = base?.generation ?? engine.EngineGeneration.empty(root, isFileIdentityCaseInsensitive());
  const manifests = await Promise.all([readGoManifests(root, listed), readModuleNames(root, listed)]);
  clock("engine-manifests");
  const update = origin.update(
    listed.map(({ file, language }) => {
      const signature = language ? signatureOf(file) : undefined;
      return { path: file, ...(language ? { language } : {}), ...(signature ? { signature } : {}) };
    }),
  );
  const stale = Array.from(update.stale(), (at) => listed[at]!.file);
  const texts = await mapLimit(stale, READ_CONCURRENCY, readSource);
  clock("engine-read");
  // Only a later update asks what the signatures vouch for, so a build without an owner saves the work.
  const signed = texts.map((text, at) => !!history && text !== null && isSigned(stale[at]!, text));
  const generation = update.finish(texts, signed, manifests.flat(), opts?.threads ?? 0);
  clock("engine-commit");
  if (opts?.report) {
    const { factsUs, tablesUs } = generation.work();
    const parts = { "engine-commit-facts": factsUs, "engine-commit-tables": tablesUs };
    (opts.report.timings.steps ??= []).push(...Object.entries(parts).map(([name, us]) => ({ name, ms: us / 1000 })));
  }
  const view = createView(engine, generation, listed);
  clock("engine-modules");
  return {
    // path-identity: spelling -- Whoever asks for a row has the spelling of the same listing.
    rows: new Map(Array.from(view.files.values(), (row) => [row.module.file, row])),
    read: new Set(stale),
    publish: (index) => {
      attachEngineView(index, view);
      // Another build may have finished in between. Its state is as good a start for the next one.
      if (history && history.newest === base) history.newest = view;
    },
  };
}

type ListedFile = { file: string; language: string | undefined };

/** The directories of the files in some languages and those around them, up to the project root. */
function directoriesOf(
  root: string,
  listed: readonly ListedFile[],
  includes: (language: string) => boolean,
): Set<string> {
  const directories = new Set<string>();
  for (const { file, language } of listed) {
    if (!language || !includes(language)) continue;
    let directory = path.posix.dirname(file);
    while (directory.length >= root.length && !directories.has(directory)) {
      directories.add(directory);
      directory = path.posix.dirname(directory);
    }
  }
  return directories;
}

async function readEach(name: string, directories: Iterable<string>): Promise<EngineManifest[]> {
  const read = await mapLimit([...directories], READ_CONCURRENCY, async (directory) => {
    const file = `${directory}/${name}`;
    try {
      return { path: file, text: await fsp.readFile(file, "utf8") };
    } catch (error) {
      return isMissingPathError(error) ? undefined : { path: file };
    }
  });
  return read.filter((entry) => entry !== undefined);
}

/** The Go manifests that the directories of the project's files lead through, and those a workspace names. */
async function readGoManifests(root: string, listed: readonly ListedFile[]): Promise<EngineManifest[]> {
  const directories = directoriesOf(root, listed, (language) => language === "go");
  const workspaces = await readEach(GO_WORKSPACE_MANIFEST, directories);
  for (const workspace of workspaces) {
    const roots = parseGoWorkModuleRoots(workspace.path, workspace.text ?? "");
    for (const used of roots) directories.add(normalizePath(used));
  }
  return [...workspaces, ...(await readEach(GO_MODULE_MANIFEST, directories))];
}

/** The package names and path mappings that lead into the project without a relative path, one per line. */
async function readModuleNames(root: string, listed: readonly ListedFile[]): Promise<EngineManifest[]> {
  const directories = directoriesOf(root, listed, (language) => language !== "go");
  const packages = await readEach("package.json", directories);
  const configs = await mapLimit([...directories], READ_CONCURRENCY, async (directory) => {
    const inputs = await loadTsconfigResolutionInputsFor(`${directory}/index.ts`, root);
    // `@app/*` is known by what stands before the star.
    const starts = Object.keys(inputs?.paths ?? {}).map((pattern) => pattern.replace(/\/?\*.*$/, ""));
    return { path: `${directory}/tsconfig.json`, text: starts.filter(Boolean).join("\n") };
  });
  return [
    ...packages.map(({ path: file, text }) => ({ path: file, text: parseJsonName(text ?? "") ?? "" })),
    ...configs.filter(({ text }) => text),
  ];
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
