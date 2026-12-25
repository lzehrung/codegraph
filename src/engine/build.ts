/** Builds the files the Rust engine owns and joins them with the rest of a project index. */
import fsp from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { buildGraphAdjacency } from "../graphs/adjacency.js";
import { buildReferenceCandidateIndex } from "../indexer/reference-candidates.js";
import type {
  BuildOptions,
  BuildReport,
  ModuleIndex,
  ProjectIndex,
  ProjectIndexManifestEntry,
} from "../indexer/types.js";
import type { Edge } from "../types.js";
import { mapLimit } from "../util/concurrency.js";
import { fileIdentityKey, isFileIdentityCaseInsensitive, normalizePath } from "../util/paths.js";
import { parseJsonName } from "../util/project-files/parsers.js";
import { loadTsconfigResolutionInputsFor } from "../util/resolution/tsconfig.js";
import { GO_MODULE_MANIFEST, GO_WORKSPACE_MANIFEST, parseGoWorkModuleRoots } from "../util/resolution/go.js";
import type { EngineBinding, EngineGeneration, EngineListedFile, EngineManifest, EngineProject } from "./contracts.js";
import { decodeModules, type EngineModule } from "./modules.js";
import { engineLanguageOf } from "./selection.js";
import { attachEngineView, type EngineView } from "./view.js";

const READ_CONCURRENCY = 32;

/** The engine project of a root and the files of its newest generation, kept while a cache may be used. */
type Retained = { project: EngineProject; view?: EngineView };
const retained = new Map<string, Retained>();

export type EngineBuild = {
  /** The files another engine must index. */
  remaining: string[];
  /** The owned files as the project manifest lists them, with the state of the disk before they were read. */
  manifestEntries: ReadonlyMap<string, ProjectIndexManifestEntry>;
  /** Adds the owned files to the finished index of the remaining ones. */
  complete(index: ProjectIndex): ProjectIndex;
};

export async function buildWithEngine(
  engine: EngineBinding,
  projectRoot: string,
  files: readonly string[],
  opts: BuildOptions | undefined,
  readSource: (file: string) => Promise<string>,
): Promise<EngineBuild | undefined> {
  const root = normalizePath(path.resolve(projectRoot));
  const listed = files.map((file) => ({
    file: normalizePath(file),
    language: engineLanguageOf(file, opts?.languageExtensions),
  }));
  if (!listed.some(({ language }) => language)) return undefined;
  const clock = stepClock(opts?.report);
  const state = (opts?.cache ?? "off") === "off" ? newProject(engine, root) : retainedProject(engine, root);
  const { project } = state;
  const [signed, ...manifests] = await Promise.all([
    signFiles(listed),
    readGoManifests(root, listed),
    readModuleNames(root, listed),
  ]);
  clock("engine-signatures");
  const stale = project.stage(signed);
  const texts = await mapLimit(stale, READ_CONCURRENCY, async (at) => {
    try {
      return await readSource(listed[at]!.file);
    } catch {
      return null;
    }
  });
  clock("engine-read");
  const generation = project.commit(stale, texts, manifests.flat(), opts?.threads ?? 0);
  clock("engine-commit");
  const update = project.lastUpdate();
  if (update && opts?.report) {
    const { factsUs, tablesUs } = update;
    const parts = { "engine-commit-facts": factsUs, "engine-commit-tables": tablesUs };
    (opts.report.timings.steps ??= []).push(...Object.entries(parts).map(([name, us]) => ({ name, ms: us / 1000 })));
  }
  const view = createView(engine, generation, listed, state.view);
  clock("engine-modules");
  state.view = view;
  const owned = signed.filter(({ language }) => language);
  const manifestEntries = new Map(owned.map(({ path: file, signature }) => [file, { sig: signature }]));
  return {
    remaining: listed.filter(({ language }) => !language).map(({ file }) => file),
    manifestEntries,
    complete: (index) => {
      clock("engine-others");
      const completed = joinIndex(index, listed, view, manifestEntries);
      attachEngineView(completed, view);
      clock("engine-join");
      return completed;
    },
  };
}

function newProject(engine: EngineBinding, root: string): Retained {
  return { project: new engine.EngineProject(root, isFileIdentityCaseInsensitive()) };
}

function retainedProject(engine: EngineBinding, root: string): Retained {
  const key = fileIdentityKey(root);
  let known = retained.get(key);
  if (!known) retained.set(key, (known = newProject(engine, root)));
  return known;
}

type ListedFile = { file: string; language: string | undefined };

/** Only owned files need a signature: the engine never reads the others. */
async function signFiles(listed: readonly ListedFile[]): Promise<EngineListedFile[]> {
  return await mapLimit([...listed], READ_CONCURRENCY, async ({ file, language }) => {
    if (!language) return { path: file, signature: "" };
    try {
      // The first two parts are the manifest's form of a signature. The change time also tells an edit that put the old
      // modification time back.
      const { mtimeMs, ctimeMs, size } = await fsp.stat(file);
      return { path: file, language, signature: `${mtimeMs}:${size}:${ctimeMs}` };
    } catch {
      return { path: file, language, signature: "0:0" };
    }
  });
}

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
  const texts = await mapLimit([...directories], READ_CONCURRENCY, async (directory) => {
    const file = `${directory}/${name}`;
    const text = await fsp.readFile(file, "utf8").catch(() => null);
    return text === null ? null : { path: file, text };
  });
  return texts.filter((entry) => entry !== null);
}

/** The Go manifests that the directories of the project's files lead through, and those a workspace names. */
async function readGoManifests(root: string, listed: readonly ListedFile[]): Promise<EngineManifest[]> {
  const directories = directoriesOf(root, listed, (language) => language === "go");
  const workspaces = await readEach(GO_WORKSPACE_MANIFEST, directories);
  for (const workspace of workspaces) {
    for (const used of parseGoWorkModuleRoots(workspace.path, workspace.text)) directories.add(normalizePath(used));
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
    ...packages.map(({ path: file, text }) => ({ path: file, text: parseJsonName(text) ?? "" })),
    ...configs.filter(({ text }) => text),
  ];
}

/** Decodes what changed since the previous view and takes over the module objects of everything else. */
function createView(
  binding: EngineBinding,
  generation: EngineGeneration,
  listed: readonly ListedFile[],
  previous: EngineView | undefined,
): EngineView {
  const all = generation.files();
  const files = new Map<number, EngineModule>();
  const numbers = new Map<string, number>();
  const changed = previous ? new Set(generation.changedModules(previous.generation)) : undefined;
  const wanted: number[] = [];
  const paths = new Map<number, string>();
  for (const [at, number] of all.entries()) {
    const { file, language } = listed[at]!;
    paths.set(number, file);
    if (!language) continue;
    numbers.set(fileIdentityKey(file), number);
    const known = changed?.has(number) ? undefined : previous?.files.get(number);
    if (known?.module.file === file) files.set(number, known);
    else wanted.push(number);
  }
  const columns = generation.modules(Uint32Array.from(wanted));
  decodeModules(
    columns,
    (number) => paths.get(number) ?? "",
    (number, decoded) => files.set(number, decoded),
  );
  return { binding, generation, files, numbers };
}

/** One index with the modules of both engines, in the order of the project's file list. */
function joinIndex(
  index: ProjectIndex,
  listed: readonly ListedFile[],
  view: EngineView,
  manifestEntries: ReadonlyMap<string, ProjectIndexManifestEntry>,
): ProjectIndex {
  const modules = new Map<string, ModuleIndex>();
  const edgesOf = new Map<string, Edge[]>();
  for (const edge of index.graph.edges) {
    const edges = edgesOf.get(edge.from);
    if (edges) edges.push(edge);
    else edgesOf.set(edge.from, [edge]);
  }
  const nodes = new Set<string>();
  const edges: Edge[] = [];
  for (const { file } of listed) {
    nodes.add(file);
    const key = fileIdentityKey(file);
    const number = view.numbers.get(key);
    const owned = number === undefined ? undefined : view.files.get(number);
    const module = owned?.module ?? index.byFile.get(key);
    if (module) modules.set(key, module);
    edges.push(...(owned?.edges ?? edgesOf.get(file) ?? []));
    edgesOf.delete(file);
  }
  // Files the other engine added itself, such as an imported JSON file.
  for (const [key, module] of index.byFile) if (!modules.has(key)) modules.set(key, module);
  for (const rest of edgesOf.values()) edges.push(...rest);
  for (const node of index.graph.nodes) nodes.add(node);
  const graph = { nodes, edges };
  // The identity names the other engine's part alone, so nothing stored on disk may be read or written under it.
  const { projectSnapshotIdentity: _, ...rest } = index;
  return {
    ...rest,
    manifestEntries: new Map([...(index.manifestEntries ?? []), ...manifestEntries]),
    graph,
    graphAdjacency: buildGraphAdjacency(graph),
    modules,
    byFile: modules,
    referenceCandidates: buildReferenceCandidateIndex(modules),
  };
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
