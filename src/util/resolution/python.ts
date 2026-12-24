import fs, { type Dirent } from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { currentProbeCache, probeKind, type FsProbeCache } from "../fs-probe-cache.js";
import {
  confineResolvedPath,
  directoryListingPath,
  fileIdentityKey,
  isFilePathWithinRoot,
  normalizePath,
} from "../paths.js";
import { fileExists } from "../workspace.js";
import { listProjectFiles } from "../project-files.js";
import { normalizePythonIdentifier } from "../python-targets.js";
import { PYTHON_PACKAGE_MANIFEST_NAMES, resolveNearestManifestRoot } from "./files.js";
import {
  PYTHON_MANIFEST,
  parsePythonSourceLayout,
  readPythonRootManifest,
  type PythonSourceLayout,
} from "./python-source-layout.js";

type FileId = string;

type PythonResolution = string | { file: string } | { external: string; candidates?: string[] };

type PythonFallbackRoots = { anchor: string | undefined; parent: string | undefined };
type PackagingInputs = {
  digest?: string;
  layout?: PythonSourceLayout;
};

const resolvePythonModuleCache = new Map<string, PythonResolution>();

const LISTED_FILE = 1;
const LISTED_DIRECTORY = 2;
const LISTED_LINK = 4;

/**
 * What one index build reads while it resolves Python imports, kept as long as the build's probe cache snapshot (a
 * reset drops it, and the next build reads its own). Each answer is what the replaced `statSync`, `readdirSync`, or
 * computation gives for the same inputs and spelling; outside a build every call reads the file system.
 */
type PythonBuildProbes = {
  /** `statSync(path).isDirectory()`, or `null` where `statSync` throws. */
  readonly directories: Map<string, boolean | null>;
  /** The `LISTED_*` kinds `readdirSync` reports under each entry name, or `null` where the listing throws. */
  readonly listings: Map<string, ReadonlyMap<string, number> | null>;
  /** The module path a candidate names (a file or a namespace package directory), by root and candidate. */
  readonly candidates: Map<string, Promise<string | null>>;
  /** The nearest manifest root, by root and importer directory. */
  readonly packageRoots: Map<string, Promise<string>>;
  /** Allowed fallback roots, by project root, importer directory and manifest root. */
  readonly anchors: Map<string, Promise<PythonFallbackRoots>>;
  /** Module resolutions, by root, importer directory, and specifier. */
  readonly modules: Map<string, Promise<PythonResolution>>;
};

type PythonBuildState = {
  readonly id: number;
  probes?: PythonBuildProbes;
  packaging?: PackagingInputs;
  listedFiles?: readonly string[] | ReadonlySet<string>;
  acceptedPaths?: ReadonlySet<string>;
};

const pythonBuildStates = new WeakMap<FsProbeCache, PythonBuildState>();

function currentPythonBuildState(): PythonBuildState | undefined {
  const probes = currentProbeCache();
  if (!probes) return undefined;
  let state = pythonBuildStates.get(probes);
  if (state?.id !== probes.id) {
    state = { id: probes.id };
    pythonBuildStates.set(probes, state);
  }
  return state;
}

function currentPythonBuildProbes(): PythonBuildProbes | undefined {
  const state = currentPythonBuildState();
  if (!state) return undefined;
  return (state.probes ??= {
    directories: new Map(),
    listings: new Map(),
    candidates: new Map(),
    packageRoots: new Map(),
    anchors: new Map(),
    modules: new Map(),
  });
}

/** What `compute` gives for `key`, computed once per build; outside a build (no `memo`) every call computes. */
function rememberInBuild<T>(
  memo: Map<string, Promise<T>> | undefined,
  key: string,
  compute: () => Promise<T>,
): Promise<T> {
  if (!memo) return compute();
  let result = memo.get(key);
  if (!result) {
    result = compute();
    memo.set(key, result);
  }
  return result;
}

/** `statSync(target).isDirectory()`, or `null` where `statSync` throws. */
function statIsDirectory(target: string, probes: PythonBuildProbes | undefined): boolean | null {
  const remembered = probes?.directories.get(target);
  if (remembered !== undefined) return remembered;
  let isDirectory: boolean | null;
  try {
    isDirectory = fs.statSync(target).isDirectory();
  } catch {
    isDirectory = null;
  }
  probes?.directories.set(target, isDirectory);
  return isDirectory;
}

/** What `readdirSync` reports under each entry name, without following links, or `null` where it throws. */
function listedKinds(directory: string, probes: PythonBuildProbes | undefined): ReadonlyMap<string, number> | null {
  const remembered = probes?.listings.get(directory);
  if (remembered !== undefined) return remembered;
  let kinds: Map<string, number> | null = new Map();
  try {
    for (const entry of fs.readdirSync(directoryListingPath(directory), { withFileTypes: true })) {
      const kind =
        (entry.isFile() ? LISTED_FILE : 0) |
        (entry.isDirectory() ? LISTED_DIRECTORY : 0) |
        (entry.isSymbolicLink() ? LISTED_LINK : 0);
      if (kind) kinds.set(entry.name, (kinds.get(entry.name) ?? 0) | kind);
    }
  } catch {
    kinds = null;
  }
  probes?.listings.set(directory, kinds);
  return kinds;
}

function isListedAs(kinds: ReadonlyMap<string, number>, name: string, kind: number): boolean {
  return !!((kinds.get(name) ?? 0) & kind);
}

function pythonResolutionCacheKey(
  projectRoot: string,
  fromFile: string,
  moduleName: string | null,
  importDotCount: number,
): string {
  const normalizedRoot = normalizePath(path.resolve(projectRoot));
  const normalizedFromFile = normalizePath(path.resolve(fromFile));
  return `${normalizedRoot}::${normalizedFromFile}::${".".repeat(importDotCount)}${moduleName ?? ""}`;
}

async function findPythonFallbackRoots(
  root: string,
  startDir: string,
  manifestRoot: string,
): Promise<PythonFallbackRoots> {
  let dir = startDir;
  let topWithInit = startDir;
  const manifestKey = fileIdentityKey(path.resolve(manifestRoot));
  while (true) {
    if (await fileExists(path.join(dir, "__init__.py"))) {
      topWithInit = dir;
    }
    if (fileIdentityKey(path.resolve(dir)) === manifestKey) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const files = currentPythonBuildState()?.listedFiles ? await acceptedPythonPaths(root) : undefined;
  const projectKey = fileIdentityKey(path.resolve(root));
  const canSearchFrom = async (directory: string): Promise<boolean> => {
    const resolved = path.resolve(directory);
    const key = fileIdentityKey(resolved);
    if (key === projectKey || key === manifestKey) return true;
    const runtime = `${normalizePath(resolved)}/__init__.py`;
    const stub = `${runtime}i`;
    if (files) return !files.has(runtime) && !files.has(stub);
    // The candidate itself is confined later; do not probe initializers above the project.
    if (!isFilePathWithinRoot(root, resolved)) return true;
    return !(await fileExists(runtime)) && !(await fileExists(stub));
  };
  const parent = path.dirname(topWithInit);
  return {
    anchor: (await canSearchFrom(topWithInit)) ? topWithInit : undefined,
    parent: (await canSearchFrom(parent)) ? parent : undefined,
  };
}

function isPythonSourceFileName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.endsWith(".py") || lower.endsWith(".pyi");
}

async function directoryContainsImportablePython(dirPath: string, seen: Set<string>): Promise<boolean> {
  const key = path.resolve(dirPath);
  if (seen.has(key)) return false;
  seen.add(key);
  let entries: Dirent[];
  try {
    entries = await fsp.readdir(directoryListingPath(dirPath), { withFileTypes: true });
  } catch {
    return false;
  }
  const subdirs: string[] = [];
  for (const entry of entries) {
    if (entry.name === "__pycache__" || entry.name.startsWith(".")) continue;
    const full = path.join(dirPath, entry.name);
    if (entry.isFile()) {
      if (isPythonSourceFileName(entry.name)) return true;
      continue;
    }
    if (entry.isDirectory()) {
      subdirs.push(full);
      continue;
    }
    if (!entry.isSymbolicLink()) continue;
    try {
      const st = await fsp.stat(full);
      if (st.isFile()) {
        if (isPythonSourceFileName(entry.name)) return true;
      } else if (st.isDirectory()) {
        subdirs.push(full);
      }
    } catch {
      // Dangling symlink: not an importable member.
    }
  }
  for (const sub of subdirs) {
    if (await directoryContainsImportablePython(sub, seen)) return true;
  }
  return false;
}

async function isPythonDirectoryModule(dirPath: string): Promise<boolean> {
  return directoryContainsImportablePython(dirPath, new Set());
}

/**
 * A candidate outside the root fails without a probe, as in `confineResolvedPath`. A missing one fails on its kind,
 * before the physical confinement check reads real paths.
 */
async function acceptPythonModule(projectRoot: string, candidate: string): Promise<string | null> {
  if (!isFilePathWithinRoot(projectRoot, path.resolve(candidate))) return null;
  const kind = await probeKind(candidate);
  if (kind !== "file" && kind !== "directory") return null;
  const confined = await confineResolvedPath(projectRoot, candidate);
  if (!confined) return null;
  if (kind === "file") return normalizePath(confined);
  return (await isPythonDirectoryModule(confined)) ? normalizePath(confined) : null;
}

/** The first candidate that names a module, each checked once per build. */
async function firstPythonModule(
  projectRoot: string,
  candidates: readonly string[],
  probes: PythonBuildProbes | undefined,
): Promise<string | null> {
  for (const candidate of candidates) {
    const accepted = await rememberInBuild(probes?.candidates, `${projectRoot}\0${candidate}`, () =>
      acceptPythonModule(projectRoot, candidate),
    );
    if (accepted) return accepted;
  }
  return null;
}

function pythonFileCandidates(basePath: string): string[] {
  return [
    basePath + ".py",
    basePath + ".pyi",
    path.join(basePath, "__init__.py"),
    path.join(basePath, "__init__.pyi"),
    basePath,
  ];
}

/** The accepted index listing decides which files can prove a package, conflict, or nested boundary. */
export function setPythonResolutionFiles(files: readonly string[] | ReadonlySet<string>): void {
  const state = currentPythonBuildState();
  if (state && !state.listedFiles) state.listedFiles = files;
}

/** Share the content read between fingerprinting and the Python resolver in this build. */
export function pythonPackagingInputs(root: string): PackagingInputs {
  const state = currentPythonBuildState();
  if (state?.packaging) return state.packaging;
  const manifest = readPythonRootManifest(root);
  const layout = manifest?.source === undefined ? null : parsePythonSourceLayout(manifest.source);
  const inputs: PackagingInputs = {
    ...(manifest ? { digest: manifest.digest } : {}),
    ...(layout ? { layout } : {}),
  };
  if (state) state.packaging = inputs;
  return inputs;
}

async function acceptedPythonPaths(root: string): Promise<ReadonlySet<string>> {
  const state = currentPythonBuildState();
  if (state?.acceptedPaths) return state.acceptedPaths;
  const listed = state?.listedFiles;
  const paths = listed && "has" in listed ? listed : new Set(listed ?? (await listProjectFiles(root)));
  if (state) state.acceptedPaths = paths;
  return paths;
}

/** The walk is bounded by the path the import names, not the number of files in the subtree. */
function hasPythonBoundary(stop: string, directory: string, files: ReadonlySet<string>): boolean {
  while (directory !== stop && isFilePathWithinRoot(stop, directory)) {
    if (files.has(`${directory}/${PYTHON_MANIFEST}`)) return true;
    const parent = path.posix.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return false;
}

function regularInitializer(directory: string, files: ReadonlySet<string>): string | undefined {
  const candidate = `${directory}/__init__.py`;
  return files.has(candidate) ? candidate : undefined;
}

/** A regular child shadows a sibling module. Null means denied; undefined means the layout does not prove a target. */
function packagedChild(
  directory: string,
  qualified: string,
  files: ReadonlySet<string>,
  layout?: PythonSourceLayout,
): string | null | undefined {
  const initializer = regularInitializer(directory, files);
  if (!initializer) {
    const module = `${directory}.py`;
    if (files.has(module)) return module;
  }
  if (layout && (!layout.includesPackage(qualified) || files.has(`${directory}/${PYTHON_MANIFEST}`))) {
    return null;
  }
  return initializer;
}

/** Read an absolute child's target with the same constraints used to resolve a dotted packaged import. */
export async function resolvePackagedPythonChild(
  root: string,
  initializer: string,
  imported: string,
): Promise<string | undefined> {
  if (path.posix.basename(initializer) !== "__init__.py") return undefined;
  const { layout } = pythonPackagingInputs(root);
  if (!layout) return undefined;
  const base = path.posix.dirname(initializer);
  const source = path.posix.join(normalizePath(path.resolve(root)), "src");
  const packageName = path.posix.relative(source, base).replaceAll("/", ".");
  const target = packagedChild(
    `${base}/${imported}`,
    `${packageName}.${imported}`,
    await acceptedPythonPaths(root),
    layout,
  );
  return target ? ((await confineResolvedPath(root, target)) ?? undefined) : undefined;
}

function packagedDescendant(
  rootTarget: string,
  name: string,
  parts: readonly string[],
  files: ReadonlySet<string>,
  layout?: PythonSourceLayout,
  relative = false,
): string | null | undefined {
  if (parts.length === 1) return rootTarget;
  let target: string | null | undefined = rootTarget;
  let directory = path.posix.dirname(rootTarget);
  let needsRelativeLookup = false;
  for (let index = 1; index < parts.length; index++) {
    if (target && path.posix.basename(target) !== "__init__.py") return null;
    const part = normalizePythonIdentifier(parts[index]!);
    name += `.${part}`;
    directory = `${directory}/${part}`;
    target = packagedChild(directory, name, files, layout);
    if (target === null || (!relative && !target)) return target;
    if (!target) needsRelativeLookup = true;
  }
  // A relative import can already find a module through a namespace. Do not use that as layout evidence.
  return needsRelativeLookup ? undefined : target;
}

async function resolvePackagedPythonModule(
  root: string,
  directory: string,
  specifier: string,
  dots: number,
  parts: readonly string[],
): Promise<PythonResolution | null | undefined> {
  const { layout } = pythonPackagingInputs(root);
  if (!layout) return undefined;
  const logicalRoot = normalizePath(path.resolve(root));
  const source = path.posix.join(logicalRoot, "src");
  let targetParts = parts;
  if (dots) {
    // path-identity: spelling -- Strip the logical source prefix without changing the Python path's spelling.
    if (!directory.startsWith(`${source}/`)) return undefined;
    const importerParts = directory.slice(source.length + 1).split("/");
    if (!layout.includesPackage(importerParts[0]!) || dots > importerParts.length) return undefined;
    targetParts = [...importerParts.slice(0, importerParts.length - dots + 1), ...parts];
  }
  const first = targetParts[0];
  if (!first) return undefined;
  const name = normalizePythonIdentifier(first);
  if (!layout.includesPackage(name)) return undefined;
  const files = await acceptedPythonPaths(root);
  const packageDir = `${source}/${name}`;
  const initializer = regularInitializer(packageDir, files);
  const module = `${packageDir}.py`;
  // Only Flit's declared single-file module may stand in for a source package.
  const top = initializer ?? (layout.module === name && files.has(module) ? module : undefined);
  if (!top) return undefined;
  // A proven root package must not leak into an independent project through the ordinary parent anchor.
  if (hasPythonBoundary(logicalRoot, directory, files)) return dots ? undefined : null;
  if (hasPythonBoundary(logicalRoot, packageDir, files)) return { external: specifier };
  const target = packagedDescendant(top, name, targetParts, files, layout, dots > 0);
  if (dots) {
    if (target === undefined) return undefined;
    const confined = await confineResolvedPath(root, target);
    return confined ? { file: confined } : { external: specifier };
  }

  const flatDirectory = path.posix.join(logicalRoot, name);
  const flatModule = `${flatDirectory}.py`;
  const flatStub = `${flatDirectory}.pyi`;
  const flatStubInitializer = `${flatDirectory}/__init__.pyi`;
  const flatRuntimeInitializer = regularInitializer(flatDirectory, files);
  // Competing source paths must be part of the accepted listing.
  const flat = flatRuntimeInitializer ?? [flatModule, flatStubInitializer, flatStub].find((file) => files.has(file));
  if (flat || layout.hasNameClash(name)) {
    const candidates = new Set<string>([top]);
    if (target) candidates.add(target);
    if (flat) {
      // Include the flat spelling the old lookup could have selected, even when it is a stub.
      candidates.add(flat);
      const flatTarget = packagedDescendant(flat, name, targetParts, files);
      if (flatTarget) candidates.add(flatTarget);
    }
    return { external: specifier, candidates: [...candidates] };
  }
  const confined = await confineResolvedPath(root, target);
  return confined ? { file: confined } : { external: specifier };
}

export async function resolvePythonModule(
  projectRoot: string,
  fromFile: string,
  moduleName: string | null,
  importDotCount: number,
): Promise<FileId | { external: string }> {
  const target = await resolvePythonModuleDetails(projectRoot, fromFile, moduleName, importDotCount);
  if (typeof target === "string") return target;
  if ("file" in target) return target.file;
  return { external: target.external };
}

export async function resolvePythonModuleDetails(
  projectRoot: string,
  fromFile: string,
  moduleName: string | null,
  importDotCount: number,
): Promise<PythonResolution> {
  const cacheKey = pythonResolutionCacheKey(projectRoot, fromFile, moduleName, importDotCount);
  const probes = currentPythonBuildProbes();
  const cached = probes ? undefined : resolvePythonModuleCache.get(cacheKey);
  if (cached) return cached;
  // The importer reaches a resolution only through these two spellings of its directory, so a build shares each one
  // between the files of a directory.
  const resolvedDirectory = fromFile ? path.dirname(path.resolve(fromFile)) : "";
  const resolved = await rememberInBuild(
    probes?.modules,
    `${projectRoot}\0${path.dirname(fromFile)}\0${resolvedDirectory}\0${importDotCount}\0${moduleName ?? ""}`,
    () =>
      resolvePythonModuleFromDirectory(projectRoot, fromFile, resolvedDirectory, moduleName, importDotCount, probes),
  );
  if (!probes) resolvePythonModuleCache.set(cacheKey, resolved);
  return resolved;
}

async function resolvePythonModuleFromDirectory(
  projectRoot: string,
  fromFile: string,
  resolvedDirectory: string,
  moduleName: string | null,
  importDotCount: number,
  probes: PythonBuildProbes | undefined,
): Promise<PythonResolution> {
  const parts = (moduleName ? moduleName.split(".") : []).filter(Boolean);
  const specifier = ".".repeat(importDotCount) + (moduleName ?? "");
  const packaged = await resolvePackagedPythonModule(
    projectRoot,
    normalizePath(resolvedDirectory),
    specifier,
    importDotCount,
    parts,
  );
  if (packaged) return packaged;
  const fromDir = path.dirname(fromFile);
  const packageRoot = await rememberInBuild(probes?.packageRoots, `${projectRoot}\0${resolvedDirectory}`, () =>
    resolveNearestManifestRoot(projectRoot, fromFile, PYTHON_PACKAGE_MANIFEST_NAMES),
  );

  let startDir = fromDir;
  if (importDotCount > 0) {
    const stepsUp = Math.max(0, importDotCount - 1);
    for (let i = 0; i < stepsUp; i++) {
      startDir = path.dirname(startDir);
    }
  } else {
    startDir = packageRoot;
  }

  const relPath = parts.length ? path.join(...parts) : "";

  const candidates: string[] = [];
  if (relPath) {
    candidates.push(...pythonFileCandidates(path.join(startDir, relPath)));
  } else if (importDotCount > 0) {
    candidates.push(path.join(startDir, "__init__.py"));
    candidates.push(path.join(startDir, "__init__.pyi"));
    candidates.push(startDir);
  }

  const accepted = await firstPythonModule(projectRoot, candidates, probes);
  if (accepted) return accepted;

  if (importDotCount === 0 && moduleName) {
    const { anchor, parent } = await rememberInBuild(
      probes?.anchors,
      `${projectRoot}\0${fromDir}\0${packageRoot}`,
      () => findPythonFallbackRoots(projectRoot, fromDir, packageRoot),
    );

    const moduleParts = moduleName.split(".");
    // Keep only the existing roots, in the same order. An initializer does not establish a new one.
    const anchorCandidates = anchor ? pythonFileCandidates(path.join(anchor, ...moduleParts)) : [];
    if (parent && (packaged !== null || isFilePathWithinRoot(packageRoot, parent))) {
      anchorCandidates.unshift(...pythonFileCandidates(path.join(parent, ...moduleParts)));
    }
    const anchored = await firstPythonModule(projectRoot, anchorCandidates, probes);
    if (anchored) return anchored;
  }

  return { external: specifier };
}

/**
 * A module or package initializer can change a dotted import through any of its prefixes.
 * An initializer also changes the fallback import roots available to files below it.
 */
export function pythonChangedModuleMatcher(
  files: readonly string[],
): Promise<(importer: string) => (specifier: string) => boolean> | undefined {
  const names = new Set<string>();
  let initializerDirectories: Set<string> | undefined;
  for (const file of files) {
    const extension = path.extname(file);
    if (extension !== ".py" && extension !== ".pyi") continue;
    const stem = path.basename(file, extension);
    let name = stem;
    if (stem === "__init__") {
      const directory = path.dirname(file);
      (initializerDirectories ??= new Set()).add(fileIdentityKey(directory));
      name = path.basename(directory);
    }
    names.add(normalizePythonIdentifier(name));
  }
  if (!names.size) return undefined;
  const isAbsolute = (specifier: string): boolean => !specifier.startsWith(".");
  const matches = (specifier: string): boolean =>
    isAbsolute(specifier) && specifier.split(".").some((part) => names.has(normalizePythonIdentifier(part)));
  return Promise.resolve((importer) => {
    if (initializerDirectories) {
      let directory = path.dirname(importer);
      while (true) {
        if (initializerDirectories.has(fileIdentityKey(directory))) return isAbsolute;
        const parent = path.dirname(directory);
        if (parent === directory) break;
        directory = parent;
      }
    }
    return matches;
  });
}

export function clearPythonResolutionCache(): void {
  resolvePythonModuleCache.clear();
}

/**
 * The submodule `from pkg import name` binds when `pkg` has no attribute `name`: `name.py`,
 * `name.pyi`, `name/__init__.py`, `name/__init__.pyi`, then a PEP 420 directory `name/`.
 * Python compares entries case-sensitively even on case-insensitive filesystems, so `Widget`
 * never names `widget.py`; the import stays a named binding of the package attribute.
 */
export function resolvePythonSubmoduleExact(
  resolved: string | { external: string },
  imported: string,
): string | undefined {
  if (typeof resolved !== "string") return undefined;
  const probes = currentPythonBuildProbes();
  const isDirectory = statIsDirectory(resolved, probes);
  if (isDirectory === null) return undefined;
  let baseDir = resolved;
  if (!isDirectory) {
    const base = path.basename(resolved);
    if (base !== "__init__.py" && base !== "__init__.pyi") return undefined;
    baseDir = path.dirname(resolved);
  }
  const entries = listedKinds(baseDir, probes);
  if (!entries) return undefined;
  for (const fileName of [`${imported}.py`, `${imported}.pyi`]) {
    if (isListedAs(entries, fileName, LISTED_FILE)) return path.join(baseDir, fileName).replace(/\\/g, "/");
  }
  if (!isListedAs(entries, imported, LISTED_DIRECTORY)) return undefined;
  const packageDir = path.join(baseDir, imported);
  const packageEntries = listedKinds(packageDir, probes);
  if (!packageEntries) return undefined;
  for (const initializer of ["__init__.py", "__init__.pyi"]) {
    if (isListedAs(packageEntries, initializer, LISTED_FILE)) {
      return path.join(packageDir, initializer).replace(/\\/g, "/");
    }
  }
  return packageDir.replace(/\\/g, "/");
}
