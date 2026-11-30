import { AsyncLocalStorage } from "node:async_hooks";
import { normalizePath } from "../paths.js";
import { listProjectFiles, listProjectFilesWithGitCandidates, type ProjectDiscoveryContext } from "../project-files.js";
import { mapLimitSemaphore } from "../concurrency.js";
import { compareStrings } from "../strings.js";

export type LanguageProjectSymbolIndex = {
  files: string[];
  filesByPackage: Map<string, string[]>;
  filesByPackageSymbol: Map<string, Map<string, string[]>>;
};

export type DeclaredContainer = {
  name: string;
  symbols?: Iterable<string>;
};

/** What one build's project scans share until the build ends: its discovery context, and its cache entries' key. */
type ProjectScanBuild = { context: ProjectDiscoveryContext | undefined };

/** The build an async scope runs for; cleared when that build ends, so work that outlives it acts as outside any build. */
type ProjectScanScope = { build: ProjectScanBuild | undefined };

const projectScanDiscovery = new AsyncLocalStorage<ProjectScanScope>();

function currentProjectScanBuild(): ProjectScanBuild | undefined {
  return projectScanDiscovery.getStore()?.build;
}

/**
 * Runs one build with its discovery context available to its project scans, so a scan below the project root reads the
 * build's Git listing instead of listing Git again, and with its own entries in every {@link ProjectScanCache}. Each
 * build sees only its own context and entries, however builds overlap, and a build started inside another one sees only
 * its own.
 */
export async function runWithProjectScanDiscovery<T>(
  context: ProjectDiscoveryContext | undefined,
  operation: () => Promise<T>,
): Promise<T> {
  const scope: ProjectScanScope = { build: { context } };
  try {
    return await projectScanDiscovery.run(scope, operation);
  } finally {
    // Work that outlives the build can still reach this scope: it lists afresh and uses the entries outside any build.
    scope.build = undefined;
  }
}

/**
 * Values found by project scans, such as an index built from a scan root's listing or an answer taken from one. Inside
 * a build every entry is that build's own and dies with it, so one build's listing never serves another build, however
 * builds overlap. Outside any build one shared set of entries serves, filled and read outside builds.
 */
export class ProjectScanCache<Value> {
  private readonly shared = new Map<string, Value>();
  private readonly byBuild = new WeakMap<ProjectScanBuild, Map<string, Value>>();

  get(key: string): Value | undefined {
    return this.entries().get(key);
  }

  set(key: string, value: Value): void {
    this.entries().set(key, value);
  }

  delete(key: string): void {
    this.entries().delete(key);
  }

  /** Drops the shared entries and the calling build's own. */
  clear(): void {
    this.shared.clear();
    const build = currentProjectScanBuild();
    if (build) this.byBuild.delete(build);
  }

  private entries(): Map<string, Value> {
    const build = currentProjectScanBuild();
    if (!build) return this.shared;
    let entries = this.byBuild.get(build);
    if (!entries) {
      entries = new Map<string, Value>();
      this.byBuild.set(build, entries);
    }
    return entries;
  }
}

/** The files of a project scan root (a nearest manifest directory or Composer autoload root) that match `patterns`. */
export async function listProjectLanguageFiles(projectRoot: string, patterns: string[]): Promise<string[]> {
  const discoveryContext = currentProjectScanBuild()?.context;
  if (!discoveryContext) return await listProjectFiles(projectRoot, patterns);
  return await listProjectFilesWithGitCandidates(projectRoot, patterns, { discoveryContext });
}

function addProjectSymbolFile(
  index: LanguageProjectSymbolIndex,
  packageName: string,
  filePath: string,
  symbols: Set<string>,
): void {
  const packageFiles = index.filesByPackage.get(packageName) ?? [];
  packageFiles.push(filePath);
  index.filesByPackage.set(packageName, packageFiles);

  let symbolFiles = index.filesByPackageSymbol.get(packageName);
  if (!symbolFiles) {
    symbolFiles = new Map<string, string[]>();
    index.filesByPackageSymbol.set(packageName, symbolFiles);
  }
  for (const symbolName of symbols) {
    const files = symbolFiles.get(symbolName) ?? [];
    files.push(filePath);
    symbolFiles.set(symbolName, files);
  }
}

function sortProjectSymbolIndex(index: LanguageProjectSymbolIndex): void {
  for (const [packageName, files] of index.filesByPackage) {
    files.sort((left, right) => compareStrings(normalizePath(left), normalizePath(right)));
    index.filesByPackage.set(packageName, files);
  }
  for (const symbolFiles of index.filesByPackageSymbol.values()) {
    for (const [symbolName, files] of symbolFiles) {
      files.sort((left, right) => compareStrings(normalizePath(left), normalizePath(right)));
      symbolFiles.set(symbolName, files);
    }
  }
}

function mergeDeclaredContainers(containers: readonly DeclaredContainer[]): Map<string, Set<string>> {
  const merged = new Map<string, Set<string>>();
  for (const container of containers) {
    const symbols = merged.get(container.name) ?? new Set<string>();
    if (container.symbols) {
      for (const symbolName of container.symbols) symbols.add(symbolName);
    }
    merged.set(container.name, symbols);
  }
  return merged;
}

export async function buildDeclaredContainerIndex(
  projectRoot: string,
  globs: string[],
  readContainers: (filePath: string) => Promise<readonly DeclaredContainer[]>,
): Promise<LanguageProjectSymbolIndex> {
  const files = await listProjectLanguageFiles(projectRoot, globs);
  const index: LanguageProjectSymbolIndex = {
    files,
    filesByPackage: new Map<string, string[]>(),
    filesByPackageSymbol: new Map<string, Map<string, string[]>>(),
  };

  const indexEntries = await mapLimitSemaphore(files, 8, async (filePath) => {
    try {
      const containers = await readContainers(filePath);
      return { filePath, containers };
    } catch {
      // Ignore unreadable files and keep indexing the project.
      return null;
    }
  });

  for (const indexEntry of indexEntries) {
    if (!indexEntry) continue;
    for (const [containerName, symbols] of mergeDeclaredContainers(indexEntry.containers)) {
      addProjectSymbolFile(index, containerName, indexEntry.filePath, symbols);
    }
  }

  sortProjectSymbolIndex(index);
  return index;
}

export function getOrCreateProjectSymbolIndex<Index extends LanguageProjectSymbolIndex>(
  cache: ProjectScanCache<Promise<Index>>,
  projectRoot: string,
  buildIndex: () => Promise<Index>,
): Promise<Index> {
  const cached = cache.get(projectRoot);
  if (cached) return cached;
  const pending = buildIndex().catch((error) => {
    cache.delete(projectRoot);
    throw error;
  });
  cache.set(projectRoot, pending);
  return pending;
}
